import Storage from 'expo-sqlite/kv-store';
export const notificationKey=(role:string,id:string)=>`notifications:v1:${role}:${id}`;
export function loadNotifications<T>(role:string,id:string):T[]{try{const t=Storage.getItemSync(notificationKey(role,id));const v=t?JSON.parse(t):[];return Array.isArray(v)?v.slice(0,100):[];}catch{return[];}}
export function saveNotifications<T>(role:string,id:string,items:T[]){try{Storage.setItemSync(notificationKey(role,id),JSON.stringify(items.slice(0,100)));}catch{}}
export const dedupe=<T extends {id:string}>(items:T[])=>{const seen=new Set<string>();return items.filter(i=>!seen.has(i.id)&&seen.add(i.id)).slice(0,100);};
