/** Plain-text portal notice. React escapes the string, so tags stay visible as text. */
export function PortalAlertNotice({ text }: { text: string }) {
  return <p>{text}</p>;
}
