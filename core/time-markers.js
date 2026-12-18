import { findMatchesOutsideRanges } from './text-scan.js';
import { compileMarkerTemplate } from './structure-profiles.js';

const SDC_START_RE = /<!--\s*SDC-start\b([\s\S]*?)-->/gi;
const SDC_END_RE = /<!--\s*SDC-end\b([\s\S]*?)-->/gi;

function matchRangeAtComment(match, commentRanges) {
  const range = commentRanges.find(item => match.index >= item.start && match.index + match[0].length <= item.end);
  if (!range) return true;
  return range.start === match.index && range.end === match.index + match[0].length;
}

export function findTimeMarkers(text, profile, protectedRanges, commentRanges) {
  const mode = profile.time?.mode;
  if (mode === 'sdc') {
    return {
      starts: findMatchesOutsideRanges(text, SDC_START_RE, protectedRanges)
        .filter(match => matchRangeAtComment(match, commentRanges)),
      ends: findMatchesOutsideRanges(text, SDC_END_RE, protectedRanges)
        .filter(match => matchRangeAtComment(match, commentRanges)),
    };
  }
  if (mode === 'custom') {
    // Custom time templates are user literals and stay case-exact, matching
    // literal body/trailing delimiters. Only HTML tag names are case-folded.
    const startRe = compileMarkerTemplate(profile.time.startTemplate, 'g');
    const endRe = compileMarkerTemplate(profile.time.endTemplate, 'g');
    return {
      starts: startRe ? findMatchesOutsideRanges(text, startRe, protectedRanges)
        .filter(match => matchRangeAtComment(match, commentRanges)) : [],
      ends: endRe ? findMatchesOutsideRanges(text, endRe, protectedRanges)
        .filter(match => matchRangeAtComment(match, commentRanges)) : [],
    };
  }
  return { starts: [], ends: [] };
}
