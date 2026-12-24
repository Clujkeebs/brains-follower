const MARK_B_PATH =
  'M33.7 60L9.2 60L9.2 4L31 4Q41.4 4 46.9 7.7Q52.4 11.3 52.4 19.2Q52.4 22.7 51 25.3Q49.6 27.8 46.9 29.3Q44.5 30.7 41.1 31.1Q47.5 31.7 51.1 35Q54.8 38.6 54.8 44.5Q54.8 52.3 49.4 56.2Q43.8 60 33.7 60ZM21.2 35.9L21.2 50.2L33.1 50.2Q37.4 50.2 40.1 48.5Q42.7 46.7 42.7 43.1Q42.7 39.6 40.1 37.8Q37.4 35.9 33.1 35.9L21.2 35.9ZM21.2 13.8L21.2 27.2L30.7 27.2Q35.1 27.2 37.8 25.5Q40.4 23.7 40.4 20.5Q40.4 17 37.8 15.4Q35.2 13.8 30.7 13.8L21.2 13.8Z';
const MARK_CUT_PATH = 'M4 32H38V24H60V30H44V38H4Z';

/** Brains Follower mark: a B opened by a stepped follow-line cut. */
export function BrandMark() {
  return (
    <div className="brand-mark" aria-hidden="true">
      <svg viewBox="0 0 64 64" focusable="false">
        <path d={MARK_B_PATH} fill="currentColor" />
        <path d={MARK_CUT_PATH} fill="var(--mark-bg)" />
      </svg>
    </div>
  );
}
