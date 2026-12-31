// Wins, draws and losses as three separate, colored counts.
export function recordHtml(wins, draws, losses, format = String) {
  const part = (kind, n, letter) => `<em class="${kind}">${format(Number(n) || 0)}${letter}</em>`;
  return `<span class="wdl">${part('win', wins, 'W')} ${part('draw', draws, 'D')} ${part('loss', losses, 'L')}</span>`;
}
