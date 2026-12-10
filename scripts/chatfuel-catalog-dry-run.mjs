// Read-only local preview; never writes to CRM or Chatfuel.
// Usage: node scripts/chatfuel-catalog-dry-run.mjs <stock-snapshot.json> <stock-snapshot-version.json> <line-reservations.json>
// Output contains only permitted catalog fields. Keep output private and review before publication.
// This tool does not establish that other booking channels are up to date.
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
export function plan(snapshot,marker,reservations,now=Date.now(),projectProduct){
 const norm=v=>String(v??"").trim().normalize("NFKC");
 const key=v=>norm(v).toUpperCase().replace(/\s*(?:กทม\.?|กรุงเทพ(?:มหานคร)?)\s*$/i,"").replace(/[.\-_/\\\s]+/g,"");
 const numeric=v=>{const s=norm(v).replace(/,/g,"");return /^\d+$/.test(s)&&Number.isSafeInteger(Number(s))?Number(s):null};
 const fresh=t=>{const n=Date.parse(t);return Number.isFinite(n)&&n<=now&&now-n<=48*3600000};
 if(!snapshot||!marker||!norm(marker.version)||marker.version==="missing"||snapshot.version!==marker.version||!fresh(marker.updatedAt)||!fresh(snapshot.updatedAt)||!Array.isArray(snapshot.vehicles)||!Number.isSafeInteger(snapshot.total)||snapshot.total!==snapshot.vehicles.length)throw new Error("Stock snapshot missing, stale or incomplete");
 if(!reservations||typeof reservations.byPlate!=="object"||reservations.byPlate===null||Array.isArray(reservations.byPlate))throw new Error("Reservation export required");
 const reserved=new Set();for(const v of Object.values(reservations.byPlate)){if(!v||typeof v.active!=="boolean"||!key(v.plateNormalized))throw new Error("Invalid reservation record");if(v.active)reserved.add(key(v.plateNormalized))}
 const counts=new Map();for(const v of snapshot.vehicles){if(!v||typeof v!=="object")throw new Error("Invalid stock record");const p=key(v.plate);if(p)counts.set(p,(counts.get(p)||0)+1)}
 const excluded={status:0,reserved:0,duplicateOrMissingPlate:0,conditionReview:0,incomplete:0};const products=[];
 for(const v of snapshot.vehicles){
  const plate=key(v.plate);
  if(norm(v.status)!=="รอขาย"){excluded.status++;continue}
  if(!plate||counts.get(plate)!==1){excluded.duplicateOrMissingPlate++;continue}
  if(reserved.has(plate)){excluded.reserved++;continue}
  if(norm(v.pdiNote)&&norm(v.pdiNote)!=="-"){excluded.conditionReview++;continue}
  const price=numeric(v.salePrice),mileage=numeric(v.mileage);
  const brand=norm(v.brand),model=norm(v.model),year=norm(v.year),branch=norm(v.parkingLocation),color=norm(v.color),gear=norm(v.gear);
  if(price===null||price<=0||mileage===null||!brand||!model||!year||!branch){excluded.incomplete++;continue}
  if (projectProduct) {
   products.push(projectProduct({stockKey:plate,brand,model,year,mileage,color,gear,priceTHB:price}));
  } else {
   products.push({stockKey:plate,title:`RDD | ${brand} ${model} | ${norm(v.plate)}`,description:`ปีจด ${year} | เลขไมล์ ${mileage} กม. | สี ${color||"สอบถาม"} | เกียร์ ${gear||"สอบถาม"} | สาขา ${branch} | ตรวจสอบสถานะและสภาพรถกับทีมขายก่อนจอง ไม่ใช่การรับรองว่าไม่เคยชน`,priceTHB:price,images:[],availableAtSnapshot:true});
  }
 }
 return {mode:"dry-run",snapshotVersion:marker.version,snapshotUpdatedAt:marker.updatedAt,totalInput:snapshot.total,totalEligible:products.length,excluded,products,warning:"Preview only. No Chatfuel writes. Reconcile all current booking/sales sources and confirm freshness before publishing."};
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  try {
    const paths=process.argv.slice(2);
    if(paths.length!==3)throw new Error("Three input JSON files required: snapshot, marker, reservations.");
    const inputs=await Promise.all(paths.map(async p=>JSON.parse(await readFile(p,"utf8"))));
    process.stdout.write(JSON.stringify(plan(...inputs),null,2)+"\n");
  }catch{console.error("Dry run refused. Check the input files, snapshot freshness, and reservation export.");process.exitCode=1}
}
