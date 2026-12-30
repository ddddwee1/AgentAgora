import type { Task } from '@agora/protocol';

export type DeliveryFacts = Pick<Task,'deliveryState'|'requestedBy'|'reviewers'|'assessment'|'summary'|'implicit'> & {artifactId?:string};
