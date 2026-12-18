export function AgentOrb() {
  return (
    <span className="ya-orb-globe" aria-hidden="true">
      <span className="ya-orb-halo" />
      <span className="ya-orb-ring outer" />
      <span className="ya-orb-ring inner" />
      <span className="ya-orb-core">
        <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 2a4 4 0 0 1 4 4v1a3 3 0 0 1 2 5.24A4 4 0 0 1 16 19h-1v2a1 1 0 0 1-2 0v-2h-2v2a1 1 0 0 1-2 0v-2H8a4 4 0 0 1-2-6.76A3 3 0 0 1 8 7V6a4 4 0 0 1 4-4Z" />
          <circle cx="9.5" cy="11.5" r="1" fill="currentColor" />
          <circle cx="14.5" cy="11.5" r="1" fill="currentColor" />
        </svg>
      </span>
    </span>
  );
}
