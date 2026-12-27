import { randomUUID } from 'node:crypto';
import type { AgoraDaemonClient } from '@agora/daemon';
import { preview } from '../workspace-files.js';
import type { Receipt } from '../workspace-prepare.js';
import type { RemoteView } from './remote-state.js';

type Pending = { ticket:string; expires:number; workspace:string; principal:string; confirm:string; keepConfig:boolean };
export type ResetRequest =
  | {step:'preview';keepConfig:boolean}
  | {step:'apply';workspace:string;ticket:string};

// A RemoteView belongs to one browser watching one share. Rewatching, reconnecting
// or changing the selected share replaces the view and invalidates the confirmation.
export class RemoteReset {
  private readonly offers=new WeakMap<RemoteView,Pending>();
  constructor(private readonly home:string, private readonly client:AgoraDaemonClient,
    readonly complete:(receipt:Receipt)=>void) {}

  inspect(view:RemoteView,workspace:string,principal:string,request:ResetRequest) {
    this.offers.delete(view);
    if(request?.step!=='preview'||typeof request.keepConfig!=='boolean'||Object.keys(request).length!==2)
      throw new Error('请先选择重置方式');
    const {keepConfig}=request;
    const plan=preview(this.home,workspace,{kind:'reset',keepConfig});
    const ticket=randomUUID();
    if(!plan.blockers.length) this.offers.set(view,{workspace,principal,ticket,keepConfig,
      expires:Date.now()+5*60_000,confirm:plan.confirm});
    // Paths, config files, private library content and the actual confirmation digest stay on the device.
    const {members,waves,tasks,messages,evidence}=plan.stats;
    return {workspace,keepConfig,stats:{members,waves,tasks,messages,evidence},blockers:plan.blockers,estimatedBytes:plan.estimatedBytes,
      members:plan.after.members,retained:plan.bindings.filter(b=>b.retained).length,
      inactive:plan.bindings.filter(b=>!b.retained).length,
      ...(!plan.blockers.length && {ticket})};
  }

  apply(view:RemoteView,workspace:string,principal:string,request:ResetRequest) {
    const offer=this.offers.get(view);
    this.offers.delete(view);
    if(request?.step!=='apply'||Object.keys(request).length!==3||!offer||request.workspace!==workspace||
        offer.workspace!==workspace||offer.principal!==principal||request.ticket!==offer.ticket||Date.now()>=offer.expires)
      throw new Error('本次确认已失效，请重新预览');
    return this.client.request<Receipt>('workspace.web_reset',{workspaceId:workspace,operatorId:principal,
      keepConfig:offer.keepConfig,confirm:offer.confirm});
  }
}
