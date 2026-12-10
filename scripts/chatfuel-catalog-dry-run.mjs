// Read-only local preview; never writes to CRM or Chatfuel.
// Usage: node scripts/chatfuel-catalog-dry-run.mjs <stock-snapshot.json> <stock-snapshot-version.json> <line-reservations.json>
// Output is only a preview. Keep local stock input private.
// This tool does not establish that other booking channels are up to date.
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { conditionForStock, stockMayBeOffered } from "./chatfuel-catalog-recommend.mjs";
export function plan(snapshot,marker,reservations,now=Date.now(),projectProduct){
 const norm=v=>String(v??"").trim().normalize("NFKC");
 const key=v=>norm(v).toUpperCase().replace(/\s*(?:กทม\.?|กรุงเทพ(?:มหานคร)?)\s*$/i,"").replace(/[.\-_/\\\s]+/g,"");
 const numeric=v=>{const s=norm(v).replace(/,/g,"");return /^\d+$/.test(s)&&Number.isSafeInteger(Number(s))?Number(s):null};
 const fresh=t=>{const n=Date.parse(t);return Number.isFinite(n)&&n<=now&&now-n<=48*3600000};
 if(!snapshot||!marker||!norm(marker.version)||marker.version==="missing"||snapshot.version!==marker.version||!fresh(marker.updatedAt)||!fresh(snapshot.updatedAt)||!Array.isArray(snapshot.vehicles)||!Number.isSafeInteger(snapshot.total)||snapshot.total!==snapshot.vehicles.length)throw new Error("Stock snapshot missing, stale or incomplete");
 if(!reservations||typeof reservations.byPlate!=="object"||reservations.byPlate===null||Array.isArray(reservations.byPlate))throw new Error("Reservation export required");
 const reserved=new Map();for(const v of Object.values(reservations.byPlate)){if(!v||typeof v.active!=="boolean"||!key(v.plateNormalized))throw new Error("Invalid reservation record");const plate=key(v.plateNormalized);if(v.active&&!reserved.has(plate))reserved.set(plate,v.source||"line")}
 const counts=new Map();for(const v of snapshot.vehicles){if(!v||typeof v!=="object")throw new Error("Invalid stock record");const p=key(v.plate);if(p)counts.set(p,(counts.get(p)||0)+1)}
 const excluded={status:0,reserved:0,duplicateOrMissingPlate:0,incomplete:0};const products=[];
 const statusBreakdown={sold:0,booked:0,auction:0,other:0};
 const blockedByFeed=new Map();
 for(const v of snapshot.vehicles){
  const plate=key(v.plate);
  const status=norm(v.status);
  if(!stockMayBeOffered(v,now)){
   excluded.status++;
   if(/ประมูล/.test(status))statusBreakdown.auction++;
   else if(/ขายแล้ว|ส่งมอบ/.test(status))statusBreakdown.sold++;
   else if(/จอง/.test(status))statusBreakdown.booked++;
   else statusBreakdown.other++;
   continue;
  }
  if(!plate||counts.get(plate)!==1){excluded.duplicateOrMissingPlate++;continue}
  if(reserved.has(plate)){const source=reserved.get(plate);excluded.reserved++;blockedByFeed.set(source,(blockedByFeed.get(source)||0)+1);continue}
  if(!Object.hasOwn(v,"ราคาเสนอขายRT"))throw new Error("RT price column is missing from the stock export");
  if(!Object.hasOwn(v,"pdiNote"))throw new Error("PDI note column is missing from the stock export");
  const price=numeric(v["ราคาเสนอขายRT"]),mileage=numeric(v.mileage);
  const brand=norm(v.brand),model=norm(v.model),year=norm(v.year),branch=norm(v.parkingLocation),color=norm(v.color),gear=norm(v.gear);
  if(price===null||price<=0||mileage===null||!brand||!model||!year||!branch){excluded.incomplete++;continue}
  const customerDisplay={brand,model,plate:norm(v.plate),year,mileage,color,gear,parkingLocation:branch,priceTHB:price};
  const condition=conditionForStock(v.pdiNote,v.conditionReview);
  products.push(projectProduct ? projectProduct({
   ...customerDisplay,stockKey:plate,customerDisplay,vehicleGroup:norm(v.vehicleGroup),trim:norm(v.trim),
   engineDisplacement:v.engineDisplacement,...condition,
   ...(status==="รอขาย-ลาน"?{yardApprovalExpiresAt:v.yardApprovalExpiresAt}:{})
  }) : { ...customerDisplay, materialDefects:condition.materialDefects, conditionReviewPending:condition.conditionReviewPending });
 }
 return {mode:"dry-run",snapshotVersion:marker.version,snapshotUpdatedAt:marker.updatedAt,totalInput:snapshot.total,totalEligible:products.length,excluded,statusBreakdown,blockedByFeed:Object.fromEntries(blockedByFeed),products,warning:"Preview only. No Chatfuel writes. Reconcile all current booking/sales sources and confirm freshness before publishing."};
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  try {
    const paths=process.argv.slice(2);
    if(paths.length!==3)throw new Error("Three input JSON files required: snapshot, marker, reservations.");
    const inputs=await Promise.all(paths.map(async p=>JSON.parse(await readFile(p,"utf8"))));
    process.stdout.write(JSON.stringify({
      ...plan(...inputs), mode:"line-only-inspection", coverageVerified:false
    },null,2)+"\n");
  }catch{console.error("Dry run refused. Check the input files, snapshot freshness, and reservation export.");process.exitCode=1}
}
