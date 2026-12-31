/** 所有图标都继承文字颜色，按钮的可读名称由调用处提供。 */
const paths = {
  folder: 'M3 18V6a2 2 0 0 1 2-2h5l2.5 3H19a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM3 10h18',
  branch: 'M6 3v13m3 3a3 3 0 1 1-6 0 3 3 0 0 1 6 0Zm12-13a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM6 16c0-6 12 0 12-7',
  check: 'm4.5 12.5 5 5 10-11',
  chevronDown: 'm6 9 6 6 6-6',
  chevronRight: 'm9 6 6 6-6 6',
  close: 'M6 6l12 12M18 6 6 18',
  menu: 'M4 6h16M4 12h16M4 18h16',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Zm-2 5 6 6',
  settings: 'm10 2-.5 2-2.8 1.6-2-.5-2 3.5L4 10v4l-1.3 1.4 2 3.5 2-.5L9.5 20l.5 2h4l.5-2 2.8-1.6 2 .5 2-3.5L20 14v-4l1.3-1.4-2-3.5-2 .5L14.5 4 14 2Zm5.5 10a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0Z',
  plus: 'M12 4v16M4 12h16',
  arrowUp: 'M12 20V4m-7 7 7-7 7 7',
  arrowRight: 'M4 12h16m-7-7 7 7-7 7',
  arrowLeft: 'M20 12H4m7-7-7 7 7 7',
  globe: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM3 12h18M12 3c2.4 2.5 3.6 5.5 3.6 9s-1.2 6.5-3.6 9c-2.4-2.5-3.6-5.5-3.6-9S9.6 5.5 12 3Z',
  lock: 'M6 11h12v10H6ZM8.5 11V8a3.5 3.5 0 0 1 7 0v3',
  external: 'M14 4h6v6m0-6-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM12 7v5l3 2',
  chat: 'M3 16V6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H8l-5 3ZM7 9h10M7 13h6',
  browser: 'M3 18V6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM3 9h18M6.5 6.5h.1M9.5 6.5h.1',
  terminal: 'm4 6 6 6-6 6m8 0h8',
  file: 'M6 2h8l5 5v15H5V2Zm8 0v6h5M9 12h6M9 16h4',
  code: 'm7 7-5 5 5 5m10-10 5 5-5 5m-3-13-4 16',
  crew: 'M13 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM2 20v-1a4 4 0 0 1 4-4h6a4 4 0 0 1 4 4v1m0-16a4 4 0 0 1 0 8m3 3.2c2 .8 3 2 3 4.8',
  solo: 'M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM4 20a5 5 0 0 1 5-5h6a5 5 0 0 1 5 5',
  layers: 'M2 8 12 3l10 5-10 5L2 8Zm0 4 10 5 10-5M2 16l10 5 10-5',
  alert: 'M10 4a2.3 2.3 0 0 1 4 0l8 14a2 2 0 0 1-1.8 3H3.8A2 2 0 0 1 2 18ZM12 9v5m0 3v.1',
  stop: 'M6 6h12v12H6Z',
  eye: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7-10-7-10-7Zm13 0a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
  panel: 'M3 18V6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM9 4v16',
  pin: 'm15 3 6 6-2 1-4 4-1 4-8-8 4-1 4-4ZM4 20l6-6',
  archive: 'M3 4h18v4H3ZM5 8v12h14V8m-9 4h4',
  link: 'm10 14 4-4m-5 1 5-5a4 4 0 1 1 6 6l-2 2m-3-1-5 5a4 4 0 1 1-6-6l2-2',
  more: 'M5 12h.5m6.25 0h.5M18.5 12h.5',
  refresh: 'M20 10a8.1 8.1 0 1 0-.5 6M20 5v5h-5',
  bolt: 'M14 2 4 14h7l-1 8 10-12h-7Z',
  shield: 'm12 2 8 3v6c0 6-8 11-8 11s-8-5-8-11V5Zm-3 9 2 2 4-4',
  paperclip: 'M20 11 11 20a5.5 5.5 0 1 1-8-8l9-9a4 4 0 1 1 6 6L9 18a2.2 2.2 0 0 1-3-3l8-8',
  edit: 'm4 15 12-12 5 5-12 12-6 1ZM13 6l5 5',
  trash: 'M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7',
  bug: 'M15 6a3 3 0 1 0-6 0M7 7h10v9a5 5 0 0 1-10 0ZM7 10 3 7m4 7H2m5 3-4 3m14-10 4-3m-4 7h5m-5 3 4 3M12 11v10',
  test: 'M8 3h8m-6 0v7l-6 9a1.3 1.3 0 0 0 1 2h14a1.3 1.3 0 0 0 1-2l-6-9V3M7 15h10',
  key: 'M20 9a6 6 0 0 1-7.5 5.8L9 18H7v3H3v-4l5.2-6.5A6 6 0 1 1 20 9Zm-4-2h.1',
  palette: 'M12 3a9 9 0 0 0 0 18c1.5 0 2.4-1.1 2.4-2.3 0-.6-.2-1-.5-1.4-.3-.4-.5-.8-.5-1.3 0-1.2 1-2.1 2.2-2.1H17a4 4 0 0 0 4-4c0-4-4-7-9-7Zm-4 9h.1m2-4h.1m5 0h.1m3 4h.1',
  monitor: 'M3 5h18v11H3ZM8 20h8m-4-4v4',
};

export type IconName = keyof typeof paths;

export function Icon({ name, size = 16, className = '' }: { name: IconName; size?: number; className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={name === 'more' ? 3 : 1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`shrink-0 ${className}`}
      aria-hidden="true"
    >
      <path d={paths[name]} />
    </svg>
  );
}
