import { describe, expect, it } from 'vitest';
import {
  DIFF_COMMENT_CODE_LINES,
  diffCommentCode,
  diffCommentLineLabel,
  diffCommentShortLabel,
  formatDiffCommentsMessage,
  normalizeDiffCommentRange,
  type DiffComment,
} from '@talyn/shared';

const PATCH = [
  'diff --git a/src/a.ts b/src/a.ts',
  'index 1..2 100644',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,4 +1,5 @@',
  ' one',
  '-two',
  '+TWO',
  '+2.5',
  ' three',
  ' four',
  '@@ -20,2 +21,2 @@ function x() {',
  '-old twenty',
  '+new twenty-one',
  ' twenty-two',
  '\\ No newline at end of file',
].join('\n');

describe('diffCommentCode', () => {
  it.each<[string, 'additions' | 'deletions', number, number, string[]]>([
    ['an added line', 'additions', 2, 2, ['TWO']],
    ['a range of added and unchanged lines', 'additions', 1, 4, ['one', 'TWO', '2.5', 'three']],
    ['a reversed range', 'additions', 4, 2, ['TWO', '2.5', 'three']],
    ['a removed line by its old number', 'deletions', 2, 2, ['two']],
    ['unchanged lines by their old numbers', 'deletions', 3, 4, ['three', 'four']],
    ['a line in the second hunk', 'additions', 21, 22, ['new twenty-one', 'twenty-two']],
    ['a removed line in the second hunk', 'deletions', 20, 20, ['old twenty']],
    ['a range across both hunks (the gap has no lines)', 'additions', 5, 21, ['four', 'new twenty-one']],
    ['a range outside the patch', 'additions', 100, 110, []],
  ])('quotes %s', (_name, side, startLine, endLine, expected) => {
    expect(diffCommentCode(PATCH, { side, startLine, endLine })).toEqual(expected);
  });

  it.each<[string, Pick<DiffComment, 'side' | 'startLine' | 'endSide' | 'endLine'>, string[]]>([
    ['a removed line into added ones', { side: 'deletions', startLine: 2, endSide: 'additions', endLine: 3 }, ['-two', '+TWO', '+2.5']],
    ['an unchanged line into a removed one', { side: 'additions', startLine: 1, endSide: 'deletions', endLine: 2 }, [' one', '-two']],
    ['a range in the second hunk', { side: 'deletions', startLine: 20, endSide: 'additions', endLine: 22 }, ['-old twenty', '+new twenty-one', ' twenty-two']],
    ['an end not in the patch', { side: 'deletions', startLine: 2, endSide: 'additions', endLine: 99 }, []],
  ])('quotes across sides: %s, with prefixes', (_name, c, expected) => {
    expect(diffCommentCode(PATCH, c)).toEqual(expected);
  });

  it('reads CRLF patches', () => {
    expect(diffCommentCode(PATCH.replace(/\n/g, '\r\n'), { side: 'additions', startLine: 2, endLine: 2 })).toEqual(['TWO']);
  });

  it('is empty for an empty patch', () => {
    expect(diffCommentCode('', { side: 'additions', startLine: 1, endLine: 1 })).toEqual([]);
  });
});

describe('normalizeDiffCommentRange', () => {
  it.each<[string, Parameters<typeof normalizeDiffCommentRange>[1], ReturnType<typeof normalizeDiffCommentRange>]>([
    ['one side, in order', { start: 2, end: 4, side: 'additions' }, { side: 'additions', startLine: 2, endLine: 4 }],
    ['one side, dragged upward', { start: 4, end: 2, side: 'deletions' }, { side: 'deletions', startLine: 2, endLine: 4 }],
    ['no side means additions', { start: 3, end: 3 }, { side: 'additions', startLine: 3, endLine: 3 }],
    ['an endSide equal to side', { start: 3, end: 1, side: 'additions', endSide: 'additions' }, { side: 'additions', startLine: 1, endLine: 3 }],
    ['across sides, in order', { start: 2, side: 'deletions', end: 3, endSide: 'additions' }, { side: 'deletions', startLine: 2, endSide: 'additions', endLine: 3 }],
    ['across sides, dragged upward', { start: 3, side: 'additions', end: 2, endSide: 'deletions' }, { side: 'deletions', startLine: 2, endSide: 'additions', endLine: 3 }],
    ['across sides, ends not in the patch: by number', { start: 90, side: 'additions', end: 80, endSide: 'deletions' }, { side: 'deletions', startLine: 80, endSide: 'additions', endLine: 90 }],
  ])('%s', (_name, range, expected) => {
    expect(normalizeDiffCommentRange(PATCH, range)).toEqual(expected);
  });
});

describe('labels', () => {
  it.each<[Pick<DiffComment, 'side' | 'startLine' | 'endSide' | 'endLine'>, string]>([
    [{ side: 'additions', startLine: 4, endLine: 4 }, 'Line 4'],
    [{ side: 'additions', startLine: 4, endLine: 9 }, 'Lines 4-9'],
    [{ side: 'deletions', startLine: 4, endLine: 4 }, 'Line 4 of the old file (removed)'],
    [{ side: 'deletions', startLine: 4, endLine: 6 }, 'Lines 4-6 of the old file (removed)'],
    [{ side: 'deletions', startLine: 2, endSide: 'additions', endLine: 3 }, 'From line 2 of the old file to line 3 of the new file'],
  ])('%o is "%s"', (c, label) => {
    expect(diffCommentLineLabel(c)).toBe(label);
  });

  it.each([
    [{ path: 'src/lib/a.ts', startLine: 3, endLine: 3 }, 'a.ts:3'],
    [{ path: 'a.ts', startLine: 3, endLine: 8 }, 'a.ts:3-8'],
  ])('short label of %o is "%s"', (c, label) => {
    expect(diffCommentShortLabel(c)).toBe(label);
  });
});

describe('formatDiffCommentsMessage', () => {
  const c = (over: Partial<DiffComment>): DiffComment => ({
    id: Math.random().toString(),
    path: 'src/a.ts',
    side: 'additions',
    startLine: 1,
    endLine: 1,
    text: 'fix',
    ...over,
  });

  it('is empty for no comments', () => {
    expect(formatDiffCommentsMessage([])).toBe('');
  });

  it('formats one comment with its code', () => {
    expect(formatDiffCommentsMessage([c({ startLine: 12, endLine: 13, text: 'Rename this.', code: ['const a = 1;', 'const b = 2;'] })])).toBe(
      [
        'I left a comment on the diff. Address it, then tell me what you changed.',
        'The line numbers are from the diff I read. If the code has moved since, find it by the quoted lines.',
        '',
        '### `src/a.ts`',
        '',
        '**Lines 12-13**',
        '```',
        'const a = 1;',
        'const b = 2;',
        '```',
        '> Rename this.',
      ].join('\n'),
    );
  });

  it('groups by file in first-comment order and sorts lines within a file', () => {
    const msg = formatDiffCommentsMessage([
      c({ path: 'b.ts', startLine: 9, endLine: 9, text: 'B late' }),
      c({ path: 'a.ts', startLine: 3, endLine: 5, text: 'A range' }),
      c({ path: 'b.ts', startLine: 2, endLine: 2, text: 'B early' }),
    ]);
    expect(msg.split('\n').slice(0, 1)).toEqual(['I left 3 comments on the diff. Address each one, then tell me what you changed for each.']);
    const body = msg.split('\n').slice(2).filter(Boolean);
    expect(body).toEqual(['### `b.ts`', '**Line 2**', '> B early', '**Line 9**', '> B late', '### `a.ts`', '**Lines 3-5**', '> A range']);
  });

  it.each<[string, Partial<DiffComment>, string]>([
    ['names the removed side', { side: 'deletions', startLine: 4, endLine: 4 }, '**Line 4 of the old file (removed)**'],
    ['quotes every line of a multi-line comment', { text: 'one\n\ntwo' }, '> one\n>\n> two'],
    ['trims the comment', { text: '  spaced  \n' }, '> spaced'],
    ['leaves out the code block when there is no code', { code: [] }, '**Line 1**\n> fix'],
    ['marks code across sides as a diff', { side: 'deletions', endSide: 'additions', endLine: 2, code: ['-a', '+b'] }, '```diff\n-a\n+b\n```'],
    ['uses a longer fence when the code has backticks', { code: ['const s = ```x```;'] }, '````\nconst s = ```x```;\n````'],
  ])('%s', (_name, over, expected) => {
    expect(formatDiffCommentsMessage([c(over)])).toContain(expected);
  });

  it(`cuts the code after ${DIFF_COMMENT_CODE_LINES} lines and says how many are left out`, () => {
    const code = Array.from({ length: DIFF_COMMENT_CODE_LINES + 5 }, (_, i) => `line ${i + 1}`);
    const msg = formatDiffCommentsMessage([c({ startLine: 1, endLine: code.length, code })]);
    expect(msg).toContain(`line ${DIFF_COMMENT_CODE_LINES}\n`);
    expect(msg).not.toContain(`line ${DIFF_COMMENT_CODE_LINES + 1}\n`);
    expect(msg).toContain('(5 more lines not shown)');
  });
});
