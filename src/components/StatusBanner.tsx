type StatusBannerProps = {
  message: string
}

export function StatusBanner({ message }: StatusBannerProps) {
  return (
    <div className="status-row" role="status" aria-live="polite">
      <span className="status-dot" aria-hidden="true" />
      <p>{message}</p>
    </div>
  )
}
