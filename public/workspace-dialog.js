(() => {
 'use strict';let current=null,running=null,validationSequence=0;
 const fieldValidation=new WeakMap();
 const fields=body=>JSON.stringify([...body.querySelectorAll('input,select,textarea')].map(n=>[n.name||n.type,n.type==='checkbox'||n.type==='radio'?n.checked:n.value,n.type==='file'?[...n.files].map(f=>[f.name,f.size,f.lastModified]):null]));
 function mayClose(reason){
  if(!current||['completed','confirmed-discard','navigation-unload','account-change'].includes(reason))return true;
  const instance=current;
  if(instance.busy){if(!window.VoxelFeedback?.active)void window.VoxelFeedback?.show({kind:'info',title:'Action in progress',message:'Wait for the saved outcome before closing. Closing a request does not cancel a server transaction.'});return false;}
  if(instance.uncertain){if(!window.VoxelFeedback?.active)void window.VoxelFeedback?.show({kind:'warning',title:'Outcome unconfirmed',message:'The server may already have saved this action. Closing does not cancel or reverse it. Review saved records before starting another request.',actions:[{label:'Return to form'},{label:'Close and review records',run:()=>{if(current===instance){instance.dirty=false;window.VoxelOverlay?.close(instance.id,'confirmed-discard');}}}]});return false;}
  if(instance.mode==='readonly'||!instance.dirty)return true;
  if(!window.VoxelFeedback?.active)void window.VoxelFeedback?.show({kind:'warning',title:'Discard unsaved changes?',message:'Your entered values have not been saved.',actions:[{label:'Return to form'},{label:'Discard changes',run:()=>{if(current===instance){instance.dirty=false;window.VoxelOverlay?.close(instance.id,'confirmed-discard');}}}]});return false;
 }
 function cleanup(){const previous=current;if(!previous)return;current=null;previous.body.inert=false;previous.backdrop.classList.remove('active');previous.panel.classList.remove('vv-managed-dialog');previous.panel.removeAttribute('aria-busy');document.body.classList.remove('staff-dialog-open','shift-qr-dialog-open');previous.onClosed?.();if(!window.VoxelOverlay){document.body.style.overflow=previous.overflow;document.body.classList.remove('vv-overlay-open');previous.returnFocus?.focus?.({preventScroll:true});}}
 function close(id,options={}){if(!current||current.id!==id)return false;const reason=options.user?'dismiss':'completed';if(window.VoxelOverlay?.active===id)return window.VoxelOverlay.close(id,reason);if(window.VoxelFeedback?.active)return false;if(!mayClose(reason))return false;cleanup();return true;}
 function validate(body,extra=[]){
  if(!body)return false;if(body.matches?.('input,select,textarea'))body=body.closest('form,.dialog-panel')||body.parentElement||body;
  const inputs=[...(body.matches?.('input,select,textarea')?[body]:[]),...body.querySelectorAll('input,select,textarea')];
  const issues=[...extra];
  for(const field of inputs){
   const previous=fieldValidation.get(field);
   if(previous){
    const ids=(field.getAttribute('aria-describedby')||'').split(/\s+/).filter(id=>id&&id!==previous.note.id);
    if(ids.length)field.setAttribute('aria-describedby',ids.join(' '));else field.removeAttribute('aria-describedby');
    if(previous.invalid===null)field.removeAttribute('aria-invalid');else field.setAttribute('aria-invalid',previous.invalid);
    previous.note.remove();
    fieldValidation.delete(field);
   }
   if(!field.disabled&&field.willValidate&&!field.checkValidity())issues.push({field,message:field.validationMessage||'Enter a valid value.'});
  }
  if(!issues.length)return true;
  const items=[];let first=null;
  for(const issue of issues){
   const field=typeof issue.field==='string'?document.getElementById(issue.field):issue.field;
   if(!inputs.includes(field))continue;
   first ||= field;
   const name=field.labels?.[0]?.childNodes[0]?.textContent?.trim()||field.getAttribute('aria-label')||field.name||'Field';
   const existing=fieldValidation.get(field);
   if(existing){existing.note.append(' '+issue.message);}
   else{
    const note=document.createElement('span');
    note.className='vv-validation-error';
    note.id=(field.id||'vvField-'+(++validationSequence))+'-validation';
    note.textContent=issue.message;
    fieldValidation.set(field,{note,invalid:field.getAttribute('aria-invalid')});
    field.setAttribute('aria-invalid','true');
    field.setAttribute('aria-describedby',[field.getAttribute('aria-describedby')?.trim(),note.id].filter(Boolean).join(' '));
    field.after(note);
   }
   items.push(name+': '+issue.message);
  }
  void window.VoxelFeedback?.show({kind:'error',title:'Check the required information',message:'Correct the highlighted fields. Your values have been kept.',items,actions:[{label:'Return to form',run:()=>{first?.focus({preventScroll:true});first?.scrollIntoView({block:'nearest'});}}]});return false;
 }
 function open(config){
  window.VoxelFeedback?.fitViewport?.();
  if(current&&!close(current.id,{user:true}))return false;
  const backdrop=document.getElementById(config.backdrop),panel=backdrop?.querySelector('.dialog-panel'),title=document.getElementById(config.title),body=document.getElementById(config.body),primary=document.getElementById(config.primary),secondary=document.getElementById(config.secondary);
  if(!backdrop||!panel||!title||!body||!primary||!secondary)return false;
  const mode=config.mode||(config.primaryText==='Close'||typeof config.onPrimary!=='function'?'readonly':'editable'),returnFocus=document.activeElement;
  current={...config,mode,backdrop,panel,body,primary,secondary,returnFocus,overflow:document.body.style.overflow,busy:false,dirty:false};const instance=current;
  title.textContent=config.heading;body.innerHTML=config.html;body.inert=false;panel.classList.add('vv-managed-dialog');panel.dataset.dialogMode=mode;panel.setAttribute('role','dialog');panel.setAttribute('aria-modal','true');panel.setAttribute('aria-labelledby',config.title);panel.tabIndex=-1;
  primary.disabled=config.disabled===true;secondary.disabled=false;primary.removeAttribute('aria-busy');primary.hidden=false;primary.style.removeProperty('display');primary.textContent=mode==='readonly'?'Close':config.primaryText||'Save';secondary.textContent='Cancel';secondary.hidden=mode==='readonly';secondary.onclick=()=>close(instance.id,{user:true});
  primary.onclick=async()=>{if(current!==instance||instance.busy||primary.disabled)return;if(mode==='readonly')return close(instance.id,{user:true});if(!validate(body)||config.validate?.()===false)return;
   instance.owner=window.VoxelActions?.account();instance.committed=false;running=instance;instance.busy=true;primary.disabled=true;secondary.disabled=true;body.inert=true;primary.setAttribute('aria-busy','true');panel.setAttribute('aria-busy','true');const label=primary.textContent;primary.textContent=config.busyText||({Approve:'Approving…',Save:'Saving…',Reject:'Rejecting…',Archive:'Archiving…',Restore:'Restoring…',Import:'Importing…',Send:'Queueing…'})[label]||label+'…';
   try{await config.onPrimary?.();}catch(error){await window.VoxelFeedback?.show({kind:instance.committed?'warning':'error',title:instance.committed?'Saved; refresh needed':instance.uncertain?'Outcome needs confirmation':'Action could not be completed',message:instance.committed?'The change is saved. Refresh the record before taking another action.':instance.uncertain?'The server may have saved this action. Review the current record before retrying.':error.status>=500?'The server could not confirm the action. Refresh the record before retrying.':error.message||'Review the fields and retry.'});}finally{if(running===instance)running=null;instance.busy=false;if(current===instance){body.inert=false;primary.disabled=config.disabled===true||instance.uncertain===true;secondary.disabled=false;primary.textContent=instance.uncertain?'Reconcile before retry':label;if(instance.uncertain&&!body.querySelector('.action-uncertain-note')){const note=document.createElement('p');note.className='status-note action-uncertain-note';note.setAttribute('role','status');note.textContent='The outcome is unconfirmed. Review the saved record before reopening this action. No automatic retry was made.';body.append(note);}primary.removeAttribute('aria-busy');panel.removeAttribute('aria-busy');if(!window.VoxelFeedback?.active&&!panel.contains(document.activeElement))primary.focus({preventScroll:true});}}};
  body.oninput=body.onchange=()=>{if(current===instance&&mode!=='readonly')instance.dirty=fields(body)!==instance.baseline;};
  if(window.VoxelOverlay){const result=window.VoxelOverlay.open({id:config.id,root:backdrop,onClose:cleanup,beforeClose:mayClose,returnFocus});if(result===false){current=null;return false;}}else{document.body.style.overflow='hidden';document.body.classList.add('vv-overlay-open');}
  instance.baseline=fields(body);backdrop.classList.add('active');panel.focus();return true;
 }
 document.addEventListener('keydown',event=>{if(!current||window.VoxelFeedback?.active)return;const focusOwner=document.activeElement?.closest('[role="dialog"],dialog,.dialog-panel');if(focusOwner&&focusOwner!==current.panel&&!current.panel.contains(focusOwner))return;if(event.key==='Escape'){event.preventDefault();event.stopImmediatePropagation();const menu=current.body.querySelector('.record-action-menu[open]');if(menu){menu.open=false;return;}close(current.id,{user:true});}else if(event.key==='Tab'){event.stopImmediatePropagation();const nodes=[...current.panel.querySelectorAll('button,input,select,textarea,a[href],summary,[tabindex="0"]')].filter(n=>!n.disabled&&!n.closest('[inert]')&&n.getClientRects().length),first=nodes[0],last=nodes.at(-1);if(!nodes.length){event.preventDefault();current.panel.focus();}else if(!current.panel.contains(document.activeElement)){event.preventDefault();first.focus();}else if(event.shiftKey&&(document.activeElement===first||document.activeElement===current.panel)){event.preventDefault();last.focus();}else if(!event.shiftKey&&(document.activeElement===last||document.activeElement===current.panel)){event.preventDefault();first.focus();}}},true);
 window.VoxelDialog={open,close,validate,markCommitted:()=>{if(running)running.committed=true;},markUncertain:()=>{if(running)running.uncertain=true;},get running(){return running?{owner:running.owner,committed:running.committed}:null;},get active(){return current?{id:current.id,mode:current.mode,name:current.name,dirty:current.dirty,busy:current.busy}:null;}};
 window.addEventListener('storage',event=>{if(!event.key||['user','token'].includes(event.key)){window.VoxelFeedback?.close('account-change');if(current)window.VoxelOverlay?.close(current.id,'account-change');}});
 for(const event of ['vv:avatar-clear','vv:avatar-auth-required'])window.addEventListener(event,()=>{window.VoxelFeedback?.close('account-change');if(!current)return;const previous=current;window.VoxelOverlay?.close(previous.id,'account-change');previous.body.replaceChildren();});
})();
