import { createHash } from 'node:crypto';

export const CAPTION_BATCH_LIMITS={maxFiles:20,maxFileBytes:256*1024,maxTotalBytes:1024*1024,freeFileBytes:64*1024};

function timeMs(value){
  const match=String(value).match(/^(?:(\d{2,}):)?(\d{2}):(\d{2})[.,](\d{3})$/);
  if(!match)return null;
  const hours=Number(match[1]||0),minutes=Number(match[2]),seconds=Number(match[3]),millis=Number(match[4]);
  if(minutes>59||seconds>59)return null;
  return ((hours*60+minutes)*60+seconds)*1000+millis;
}

export function parseCaptionCues(content,format){
  const lines=content.replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n').split('\n');
  if(format==='vtt'&&!/^WEBVTT(?:\s|$)/.test(lines[0]||''))throw new Error('WebVTT files must start with a WEBVTT header.');
  const cues=[];
  for(let i=0;i<lines.length;i++){
    const match=lines[i].match(/(?:(\d{2,}:)?\d{2}:\d{2}[.,]\d{3})\s+-->\s+(?:(\d{2,}:)?\d{2}:\d{2}[.,]\d{3})(?:\s+.*)?$/);
    if(!match){if(lines[i].includes('-->'))cues.push({line:i+1,startMs:null,endMs:null,text:'',format});continue;}
    const parts=lines[i].split('-->'),start=parts[0].trim(),end=parts[1].trim().split(/\s+/)[0];
    const textStart=i+1;let textEnd=textStart;
    while(textEnd<lines.length&&lines[textEnd].trim())textEnd++;
    const text=lines.slice(textStart,textEnd).join('\n');
    cues.push({line:i+1,textStart,textEnd,start,end,startMs:timeMs(start),endMs:timeMs(end),text,format});
    i=textEnd;
  }
  return cues;
}

function contentSha256(text){return createHash('sha256').update(text,'utf8').digest('hex');}

function validateRules(terms,replacements){
  if(!Array.isArray(terms)||terms.length>100)throw new Error('terms must be an array with at most 100 entries.');
  if(!Array.isArray(replacements)||replacements.length>100)throw new Error('replacements must be an array with at most 100 entries.');
  for(const term of terms)if(typeof term!=='string'||!term.trim()||term.length>120)throw new Error('Each term must be a non-empty string up to 120 characters.');
  for(const item of replacements)if(!item||typeof item.find!=='string'||!item.find.trim()||item.find.length>120||typeof item.replace!=='string'||item.replace.length>120)throw new Error('Each replacement requires find and replace strings up to 120 characters.');
}

export function auditCaptionBatch({files,terms=[],replacements=[]}={}){
  validateRules(terms,replacements);
  if(!Array.isArray(files)||files.length<1||files.length>CAPTION_BATCH_LIMITS.maxFiles)throw new Error(`files must contain 1 to ${CAPTION_BATCH_LIMITS.maxFiles} subtitle files.`);
  let totalBytes=0;const results=[],seenNames=new Set(),globalTerms=terms.map(term=>({term,count:0,files:[]}));let totalDurationMs=0,totalCues=0,totalOverlapCount=0;
  for(let index=0;index<files.length;index++){
    const file=files[index];
    if(!file||typeof file.filename!=='string'||typeof file.content!=='string')throw new Error('Each file requires filename and UTF-8 content strings.');
    if(file.content.includes('\0'))throw new Error(`${file.filename}: NUL bytes are not valid subtitle text.`);
    const filename=file.filename.trim();if(!filename||filename.length>200)throw new Error('Each filename must be 1 to 200 characters.');
    if(filename==='.'||filename==='..'||/[\\/\x00-\x1f]/.test(filename))throw new Error(`${filename}: filename must be a safe basename.`);
    const folded=filename.toLowerCase();if(seenNames.has(folded))throw new Error(`${filename}: duplicate filenames are not allowed.`);seenNames.add(folded);
    const format=/\.vtt$/i.test(filename)?'vtt':/\.srt$/i.test(filename)?'srt':null;if(!format)throw new Error(`${filename}: only .srt and .vtt files are supported.`);
    const bytes=new TextEncoder().encode(file.content).length;totalBytes+=bytes;
    if(bytes>CAPTION_BATCH_LIMITS.maxFileBytes)throw new Error(`${filename}: file exceeds ${CAPTION_BATCH_LIMITS.maxFileBytes} bytes.`);
    if(totalBytes>CAPTION_BATCH_LIMITS.maxTotalBytes)throw new Error(`Batch exceeds ${CAPTION_BATCH_LIMITS.maxTotalBytes} bytes.`);
    const cues=parseCaptionCues(file.content,format);if(!cues.length)throw new Error(`${filename}: no valid subtitle cues found.`);
    const errors=[],warnings=[],localTermCounts=terms.map(()=>0);let previousEnd=-1,overlaps=0,emptyCues=0,fastCues=0,maxEnd=0;
    for(const cue of cues){
      if(cue.startMs===null||cue.endMs===null){errors.push({cue:cue.line,code:'invalid-timecode',message:'Cue has an invalid timestamp.'});continue;}
      if(cue.endMs<=cue.startMs)errors.push({cue:cue.line,code:'non-positive-duration',message:'Cue end must be after cue start.'});
      if(cue.startMs<previousEnd){overlaps++;warnings.push({cue:cue.line,code:'overlap',message:'Cue overlaps the preceding cue.'});}
      previousEnd=Math.max(previousEnd,cue.endMs);maxEnd=Math.max(maxEnd,cue.endMs);
      const plain=cue.text.replace(/<[^>]*>/g,'').replace(/\{[^}]*\}/g,'').trim();
      if(!plain){emptyCues++;warnings.push({cue:cue.line,code:'empty-text',message:'Cue has no visible text.'});}
      const duration=Math.max(1,cue.endMs-cue.startMs),chars=plain.replace(/\s/g,'').length;
      if(chars/duration*1000>20){fastCues++;warnings.push({cue:cue.line,code:'fast-reading-rate',message:'Reading rate exceeds 20 characters per second (heuristic).'});}
      for(let n=0;n<terms.length;n++){
        const escaped=terms[n].replace(/[.*+?^${}()|[\]\\]/g,'\\$&');const matches=plain.match(new RegExp(escaped,'gi'))||[];
        if(matches.length){localTermCounts[n]+=matches.length;globalTerms[n].count+=matches.length;if(!globalTerms[n].files.includes(filename))globalTerms[n].files.push(filename);}
      }
    }
    const durationMs=maxEnd;totalDurationMs+=durationMs;totalCues+=cues.length;totalOverlapCount+=overlaps;
    let output=file.content;let replacementCount=0;
    if(replacements.length){
      const newline=output.match(/\r\n|\r|\n/)?.[0]||'\n';const lines=output.replace(/\r\n?/g,'\n').split('\n');
      for(const cue of cues){for(let line=cue.textStart;line<cue.textEnd;line++)for(const rule of replacements){const escaped=rule.find.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');const re=new RegExp(escaped,'gi');const before=lines[line];lines[line]=lines[line].replace(re,rule.replace);if(before!==lines[line])replacementCount+=(before.match(re)||[]).length;}}
      output=lines.join(newline);
    }
    results.push({filename,format,bytes,cueCount:cues.length,durationMs,overlapCount:overlaps,emptyCueCount:emptyCues,fastReadingCueCount:fastCues,errors,warnings,terms:terms.map((term,n)=>({term,count:localTermCounts[n]})),sourceSha256:contentSha256(file.content),outputSha256:contentSha256(output),replacementCount,...(replacements.length?{outputContent:output}:{})});
  }
  return {fileCount:results.length,totalBytes,totalCueCount:totalCues,totalDurationMs,overlapCount:totalOverlapCount,files:results,termCounts:globalTerms.map(({term,count,files})=>({term,count,files})),replacementRulesRequested:replacements.length,replacementsMade:results.reduce((sum,file)=>sum+file.replacementCount,0),spellCheck:'Not performed; no dictionary or language model is used.',readingRateThresholdCharsPerSecond:20,notes:['Timing overlap and reading-rate checks are heuristics; review in a subtitle editor before publishing.','Only subtitle cue text is changed by replacement rules; timestamps, identifiers, and headers are preserved.']};
}
