import { formatTime, songLength } from '../storage/songs';
import type { Song } from '../storage/songs';
import { h, icon, sheet } from './dom';

export interface SongsActions {
  open(song: Song): void;
  create(): void;
  rename(song: Song): void;
  duplicate(song: Song): void;
  remove(song: Song): void;
  settings(): void;
}

const when = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

export function songsView(songs: Song[], fallback: string, act: SongsActions): HTMLElement {
  const rows = songs.map((song) => {
    const swatch = h('span', { className: 'swatch', attrs: { 'aria-hidden': 'true' } });
    swatch.style.background = song.background ?? fallback;
    const open = h('button', { type: 'button', className: 'song' }, swatch,
      h('span', { className: 'song-name', textContent: song.name }),
      h('span', { className: 'song-info', textContent: `${formatTime(songLength(song))}, changed ${when.format(new Date(song.updatedAt))}` }));
    open.onclick = () => act.open(song);
    const more = h('button', { type: 'button', className: 'square quiet', attrs: { 'aria-label': `More for ${song.name}` } }, icon('more'));
    more.onclick = () => {
      const option = (label: string, run: () => void, className = '') => {
        const b = h('button', { type: 'button', textContent: label, className });
        b.onclick = () => {
          s.el.close();
          run();
        };
        return b;
      };
      const s = sheet(song.name,
        option('Rename', () => act.rename(song)),
        option('Duplicate', () => act.duplicate(song)),
        option('Delete', () => act.remove(song), 'danger'));
    };
    return h('li', {}, open, more);
  });

  const create = h('button', { type: 'button', className: 'main' }, icon('plus'), 'New song');
  create.onclick = () => act.create();
  const settings = h('button', { type: 'button', className: 'quiet', textContent: 'Settings' });
  settings.onclick = () => act.settings();

  return h('div', { className: 'songs' },
    h('header', { className: 'top' }, h('h1', { textContent: 'Songs' }), settings),
    rows.length
      ? h('ul', { className: 'song-list' }, ...rows)
      : h('p', { className: 'empty', textContent: 'No songs yet. Start one and record your first part.' }),
    h('div', { className: 'foot' }, create,
      h('p', { className: 'hint', textContent: "Songs are kept only on this device. Clearing Chrome's site data deletes them." })));
}
