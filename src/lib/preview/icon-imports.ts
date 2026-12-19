/**
 * One entry of a lucide-react import list: `Hammer`, `Image as ImageIcon`, or
 * `type LucideIcon` (a type, which needs no runtime value).
 */
export function parseIconImport(entry: string): { local: string; icon: string } | null {
  const text = entry.trim();
  if (!text || /^type\s/.test(text)) return null;
  const match = text.match(/^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/);
  if (!match) return null;
  return { icon: match[1], local: match[2] ?? match[1] };
}
