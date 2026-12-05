using System;
using System.ComponentModel;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

public sealed class LauncherProcess
{
    private readonly SafeProcessHandle handle;
    public int Id { get; private set; }
    public bool HasExited { get { return WaitForExit(0); } }

    internal LauncherProcess(IntPtr process, int id)
    {
        handle = new SafeProcessHandle(process, true);
        Id = id;
    }

    public bool WaitForExit(int milliseconds)
    {
        uint result = WaitForSingleObject(handle, (uint)milliseconds);
        if (result == 0) return true;
        if (result == 0x102) return false;
        throw new Win32Exception(Marshal.GetLastWin32Error());
    }

    public uint ExitCode
    {
        get
        {
            uint result;
            if (!GetExitCodeProcess(handle, out result)) throw new Win32Exception(Marshal.GetLastWin32Error());
            return result;
        }
    }

    [DllImport("kernel32.dll", SetLastError = true)] private static extern uint WaitForSingleObject(SafeProcessHandle handle, uint timeout);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool GetExitCodeProcess(SafeProcessHandle handle, out uint result);
}

// Assign children when Windows creates them so none can outlive the startup window.
public sealed class LauncherJob : IDisposable
{
    private IntPtr job;

    public LauncherJob()
    {
        job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw Error();
        var limits = new JobLimits();
        limits.Basic.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if (!SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(limits)))
        {
            var error = Error();
            Dispose();
            throw error;
        }
    }

    public LauncherProcess Start(string executable, string[] arguments, string directory, string logPath)
    {
        if (job == IntPtr.Zero) throw new ObjectDisposedException("LauncherJob");
        var inherited = new SecurityAttributes { Size = Marshal.SizeOf(typeof(SecurityAttributes)), Inherit = true };
        IntPtr log = new IntPtr(-1), input = new IntPtr(-1), attributes = IntPtr.Zero;
        IntPtr values = IntPtr.Zero;
        bool initialized = false;
        try
        {
            log = CreateFile(logPath, 0x40000000, 3, ref inherited, 2, 0x80, IntPtr.Zero);
            if (log == new IntPtr(-1)) throw Error();
            input = CreateFile("NUL", 0x80000000, 3, ref inherited, 3, 0x80, IntPtr.Zero);
            if (input == new IntPtr(-1)) throw Error();

            IntPtr size = IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref size);
            attributes = Marshal.AllocHGlobal(size);
            if (!InitializeProcThreadAttributeList(attributes, 2, 0, ref size)) throw Error();
            initialized = true;
            values = Marshal.AllocHGlobal(3 * IntPtr.Size);
            Marshal.WriteIntPtr(values, job);
            Marshal.WriteIntPtr(values, IntPtr.Size, log);
            Marshal.WriteIntPtr(values, 2 * IntPtr.Size, input);
            // Only pass the log and NUL handles. The launcher alone holds the job handle.
            if (!UpdateProcThreadAttribute(attributes, 0, new IntPtr(0x2000D), values, new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero)) throw Error();
            if (!UpdateProcThreadAttribute(attributes, 0, new IntPtr(0x20002), IntPtr.Add(values, IntPtr.Size), new IntPtr(2 * IntPtr.Size), IntPtr.Zero, IntPtr.Zero)) throw Error();

            var startup = new StartupInfoEx { Attributes = attributes };
            startup.Info.Size = Marshal.SizeOf(startup);
            startup.Info.Flags = 0x100; // STARTF_USESTDHANDLES
            startup.Info.Input = input;
            startup.Info.Output = log;
            startup.Info.Error = log;
            var command = new StringBuilder(string.Join(" ", new[] { executable }.Concat(arguments).Select(Quote)));
            ProcessInformation child;
            // EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW
            if (!CreateProcess(executable, command, IntPtr.Zero, IntPtr.Zero, true, 0x08080000, IntPtr.Zero, directory, ref startup, out child)) throw Error();
            CloseHandle(child.Thread);
            return new LauncherProcess(child.Process, child.Id);
        }
        finally
        {
            if (initialized) DeleteProcThreadAttributeList(attributes);
            if (attributes != IntPtr.Zero) Marshal.FreeHGlobal(attributes);
            if (values != IntPtr.Zero) Marshal.FreeHGlobal(values);
            if (log != new IntPtr(-1)) CloseHandle(log);
            if (input != new IntPtr(-1)) CloseHandle(input);
        }
    }

    public bool OwnsRunningProcess(int id)
    {
        var process = OpenProcess(0x101000, false, id); // SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION
        if (process == IntPtr.Zero) return false;
        try
        {
            bool member;
            return IsProcessInJob(process, job, out member) && member && WaitForSingleObject(process, 0) == 0x102;
        }
        finally { CloseHandle(process); }
    }

    public void Dispose()
    {
        if (job == IntPtr.Zero) return;
        CloseHandle(job);
        job = IntPtr.Zero;
    }

    private static string Quote(string argument)
    {
        var escaped = Regex.Replace(argument, "(\\\\*)(\"|$)", match =>
            match.Groups[1].Value + match.Groups[1].Value + (match.Groups[2].Length == 0 ? "" : "\\\""));
        return "\"" + escaped + "\"";
    }

    private static Win32Exception Error() { return new Win32Exception(Marshal.GetLastWin32Error()); }

    [StructLayout(LayoutKind.Sequential)] private struct SecurityAttributes
    { public int Size; public IntPtr Descriptor; [MarshalAs(UnmanagedType.Bool)] public bool Inherit; }
    [StructLayout(LayoutKind.Sequential)] private struct BasicLimits
    { public long ProcessTime, JobTime; public uint LimitFlags; public IntPtr WorkingSetMin, WorkingSetMax; public uint ProcessLimit; public IntPtr Affinity; public uint Priority, SchedulingClass; }
    [StructLayout(LayoutKind.Sequential)] private struct JobLimits
    { public BasicLimits Basic; public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes; public IntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory; }
    [StructLayout(LayoutKind.Sequential)] private struct StartupInfo
    { public int Size; public IntPtr Reserved, Desktop, Title; public uint X, Y, Width, Height, XChars, YChars, Fill, Flags; public short ShowWindow, ReservedCount; public IntPtr Reserved2, Input, Output, Error; }
    [StructLayout(LayoutKind.Sequential)] private struct StartupInfoEx
    { public StartupInfo Info; public IntPtr Attributes; }
    [StructLayout(LayoutKind.Sequential)] private struct ProcessInformation
    { public IntPtr Process, Thread; public int Id, ThreadId; }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern IntPtr CreateJobObject(IntPtr security, string name);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool SetInformationJobObject(IntPtr job, int kind, ref JobLimits limits, uint size);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern IntPtr CreateFile(string name, uint access, uint share, ref SecurityAttributes security, uint mode, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, uint flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr resultSize);
    [DllImport("kernel32.dll")] private static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool CreateProcess(string executable, StringBuilder commandLine, IntPtr processSecurity, IntPtr threadSecurity, bool inherit, uint flags, IntPtr environment, string directory, ref StartupInfoEx startup, out ProcessInformation process);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr OpenProcess(uint access, bool inherit, int id);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool member);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
}
