const ExcelJS=require('exceljs');const fs=require('fs');const tok=fs.readFileSync('../../tmp/qa124/tok.txt','utf8').trim();const H={Authorization:'Bearer '+tok};
const T=c=>{const v=c.value;if(v==null)return '';if(v instanceof Date)return v.toISOString();if(typeof v==='object'){if(v.richText)return v.richText.map(t=>t.text).join('');if(v.result!==undefined)return String(v.result);return ''}return String(v)};
(async()=>{for(const id of process.argv.slice(2)){
const p=await (await fetch(`http://127.0.0.1:3000/api/v1/leads/${id}/impl-project/plan/proposal`,{headers:H})).json();
console.log('== '+id+' proposal keys',Object.keys(p).join(','), JSON.stringify(p.summary||p.project||{}).slice(0,400));
const r=await fetch(`http://127.0.0.1:3000/api/v1/leads/${id}/impl-project/plan/schedule-xlsx`,{headers:H});console.log('HTTP',r.status,r.headers.get('content-disposition'));if(!r.ok){console.log(await r.text());continue}
const buf=Buffer.from(await r.arrayBuffer());fs.writeFileSync(`C:/Users/TU HUYNH/grokshots/tien-do-${id}.xlsx`,buf);
const wb=new ExcelJS.Workbook();await wb.xlsx.load(buf);
for(const ws of wb.worksheets){console.log('--',ws.name,ws.rowCount+'x'+ws.columnCount);let n=0;ws.eachRow((row,ri)=>{if(ws.name==='Gantt'&&ri>3)return;if(ws.name==='Tiến độ theo ngày'&&n>60)return;n++;const a=[];row.eachCell((c,ci)=>{const t=T(c).trim();if(t)a.push(t.slice(0,40))});console.log(ri,a.join(' | '),'f='+(row.getCell(1).font?.size||'')+'/'+(row.getCell(2).numFmt||''))})}}})().catch(e=>{console.error(e);process.exit(1)});