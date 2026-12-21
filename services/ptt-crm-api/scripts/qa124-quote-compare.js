const ExcelJS=require('exceljs');const T=c=>{try{const v=c.value;if(v==null)return '';if(typeof v==='object'){if(v.richText)return v.richText.map(t=>t.text).join('');if(v.result!==undefined)return String(v.result);if(v.text)return String(v.text);return ''}return String(v)}catch(e){return ''}};const fs=require('fs');
const tok=fs.readFileSync('../../tmp/qa124/tok.txt','utf8').trim();const H={Authorization:'Bearer '+tok};
(async()=>{for(const id of process.argv.slice(2)){
 const q=await (await fetch(`http://127.0.0.1:3000/api/v1/leads/${id}/presales/quote-sheet`,{headers:H})).json();
 const r=await fetch(`http://127.0.0.1:3000/api/v1/leads/${id}/presales/quote-sheet/xlsx`,{headers:H});
 if(!r.ok){console.log(id,'xlsx HTTP',r.status,'sheet total',q.total_vnd,'grand',q.grand_total_vnd,'incl',q.included_count);continue;}
 const wb=new ExcelJS.Workbook();await wb.xlsx.load(Buffer.from(await r.arrayBuffer()));const ws=wb.worksheets[0];
 let descCol=null,hdr=null,amtCol=null;ws.eachRow((row,ri)=>{row.eachCell((c,ci)=>{const v=T(c).trim();if(v==='Mô tả'&&!descCol){descCol=ci;hdr=ri}if(/THÀNH TIỀN/i.test(v)&&!amtCol)amtCol=ci;});});
 let dash=0,filled=0,sum=0,sample='';const totals=[];
 ws.eachRow((row,ri)=>{const vals=(row.values||[]).map(x=>x&&x.result!==undefined?x.result:x);const txt=vals.filter(x=>typeof x==='string').join(' ');
  if(/tổng|TỔNG|thanh toán/i.test(txt)){const nums=vals.filter(x=>typeof x==='number');totals.push(txt.slice(0,30).replace(/\s+/g,' ')+'='+nums.join('/'));}
  if(hdr&&ri>hdr&&descCol){const d=T(row.getCell(descCol)).trim();const a=amtCol?row.getCell(amtCol).value:null;const av=a&&a.result!==undefined?a.result:a;if(typeof av==='number'&&!/tổng/i.test(txt)){sum+=av;if(d===''||d==='—')dash++;else{filled++;if(!sample)sample=d.slice(0,50)}}}});
 console.log(JSON.stringify({id,sheet_total:q.total_vnd,grand:q.grand_total_vnd,incl:q.included_count,xlsx_row_sum:sum,desc_filled:filled,desc_dash:dash,sample,totals}));
}})().catch(e=>{console.error(e.message);process.exit(1)})