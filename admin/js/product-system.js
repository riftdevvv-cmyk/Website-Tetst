(() => {
  const escapeText = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[char]));
  const slugText = value => String(value || '').normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,140);

  function imagePreviewMarkup(name = 'Product images') {
    return `<div class="form-field full"><label>${name}</label><div class="image-dropzone" data-dropzone><input type="file" name="thumbnail" accept="image/jpeg,image/png,image/webp" class="image-file"><input type="file" name="gallery" accept="image/jpeg,image/png,image/webp" multiple class="image-file"><div class="dropzone-copy"><strong>Drop images or browse</strong><small>JPG, JPEG, PNG or WEBP · max 5 MB each</small></div><div class="image-preview-list"></div></div></div>`;
  }

  function digitalDeliveryMarkup() {
    return `<div class="form-field full"><label>File digital produk</label><input class="admin-input" type="file" name="digitalFiles" accept=".pdf,.zip,.png,.jpg,.jpeg,.mp3,.mp4,.txt" multiple><small>Pilih satu atau beberapa file (maks. 10, 50 MB per file).</small></div><div class="form-field full"><label>Link file download eksternal</label><input class="admin-input" type="url" name="digitalDownloadUrl" placeholder="https://..."><input class="admin-input" type="text" name="digitalLinkLabel" placeholder="Nama file atau label download" style="margin-top:8px"><small>Alternatif upload: masukkan link Google Drive, Dropbox, atau link file lain.</small></div><div class="form-field full"><label>Kode digital / license / voucher</label><textarea class="admin-textarea" name="inventoryCodes" placeholder="Satu kode per baris atau dipisah koma"></textarea><small>Digunakan jika Tipe stok adalah Digital inventory.</small></div>`;
  }

  function bindImagePreviews(modal) {
    modal.querySelectorAll('[data-dropzone]').forEach(zone => {
      const inputs = zone.querySelectorAll('input[type=file]');
      const preview = zone.querySelector('.image-preview-list');
      zone.addEventListener('click', event => { if (!event.target.closest('.image-preview-item')) inputs[0].click(); });
      zone.addEventListener('dragover', event => { event.preventDefault(); zone.classList.add('is-dragging'); });
      zone.addEventListener('dragleave', () => zone.classList.remove('is-dragging'));
      zone.addEventListener('drop', event => {
        event.preventDefault(); zone.classList.remove('is-dragging');
        const files=[...event.dataTransfer.files].filter(file=>file.size<=5*1024*1024&&/^image\/(jpeg|png|webp)$/.test(file.type));
        if(!files.length)return;
        const transfer=new DataTransfer(); files.forEach(file=>transfer.items.add(file)); inputs[1].files=transfer.files;
        inputs[1].dispatchEvent(new Event('change',{bubbles:true}));
      });
      inputs.forEach(input => input.addEventListener('change', () => {
        const files=[...(inputs[0].files || []),...(inputs[1].files || [])];
        preview.innerHTML='';
        files.filter(file=>file.size<=5*1024*1024).forEach(file=>{const item=document.createElement('div');item.className='image-preview-item';const url=URL.createObjectURL(file);item.innerHTML=`<img src="${url}" alt=""><div><strong>${escapeText(file.name)}</strong><small>${(file.size/1024/1024).toFixed(2)} MB</small></div><button type="button" aria-label="Remove image">×</button>`;item.querySelector('button').addEventListener('click',event=>{event.stopPropagation();item.remove();URL.revokeObjectURL(url);});preview.append(item);});
      }));
    });
  }

  async function openNewProductModal() {
    const {categories=[]}=await api('/api/admin/categories');
    const options=categories.map(category=>`<option value="${category.id}">${escapeText(category.name)}</option>`).join('');
    showModal('Tambah produk',`${field('Nama produk','name','text','','required maxlength="120"')}${field('Slug produk','slug','text','','maxlength="140"')}<div class="form-field"><label>Kategori</label><select class="admin-select" name="categoryId"><option value="">Tanpa kategori</option>${options}</select></div><div class="form-field"><label>Harga reguler (IDR)</label><input class="admin-input" name="priceCents" type="number" min="0" step="1" required></div><div class="form-field"><label>Harga diskon (IDR)</label><input class="admin-input" name="discountPriceCents" type="number" min="0" step="1" placeholder="Kosongkan jika tidak ada"></div><div class="form-field"><label>Tipe stok</label><select class="admin-select" name="stockType"><option value="manual">Manual stock</option><option value="digital">Digital inventory</option><option value="unlimited">Unlimited</option></select></div><div class="form-field" data-stock-field><label>Jumlah stok</label><input class="admin-input" name="stockQuantity" type="number" min="0" value="0" required></div><div class="form-field"><label>Status publikasi</label><select class="admin-select" name="status"><option value="draft">Draft</option><option value="active">Published</option><option value="archived">Archived</option></select></div><div class="form-field"><label>Product tier</label><select class="admin-select" name="tier"><option value="common">Common</option><option value="rare">Rare</option><option value="epic">Epic</option><option value="legendary">Legendary</option></select></div><div class="form-field"><label>Jenis delivery</label><select class="admin-select" name="deliveryType"><option value="file">File download</option><option value="license">License key</option><option value="voucher">Voucher code</option><option value="manual">Manual delivery</option></select></div><div class="form-field full"><label>Deskripsi produk</label><textarea class="admin-textarea" name="description" maxlength="10000" required></textarea></div><label class="inline-check"><input type="checkbox" name="featured"> Produk unggulan</label><label class="inline-check"><input type="checkbox" name="bestSeller"> Best seller</label>${imagePreviewMarkup()}${digitalDeliveryMarkup()}`,async data=>{
      const body={name:data.get('name'),slug:data.get('slug'),categoryId:data.get('categoryId')||null,priceCents:Number(data.get('priceCents')),discountPriceCents:data.get('discountPriceCents')?Number(data.get('discountPriceCents')):null,stockType:data.get('stockType'),stockQuantity:Number(data.get('stockQuantity')||0),status:data.get('status'),tier:data.get('tier'),deliveryType:data.get('deliveryType'),description:data.get('description'),featured:data.get('featured')==='on',bestSeller:data.get('bestSeller')==='on',published:data.get('status')==='active'};
      if(!body.name.trim()||body.name.trim().length<2)throw new Error('Nama produk minimal 2 karakter.'); if(!Number.isSafeInteger(body.priceCents)||body.priceCents<0)throw new Error('Harga reguler tidak valid.'); if(body.discountPriceCents!==null&&body.discountPriceCents>=body.priceCents)throw new Error('Harga diskon harus lebih rendah dari harga reguler.');
      const created=await api('/api/admin/products',{method:'POST',body:JSON.stringify(body)});
      const thumbnail=data.get('thumbnail');
      if(thumbnail instanceof File&&thumbnail.size>0){if(thumbnail.size>5*1024*1024)throw new Error('Thumbnail melebihi 5 MB.');const form=new FormData();form.append('image',thumbnail);await api(`/api/admin/products/${created.id}/thumbnail`,{method:'POST',body:form});}
      const gallery=data.getAll('gallery').filter(file=>file instanceof File&&file.size>0);
      if(gallery.length){if(gallery.some(file=>file.size>5*1024*1024))throw new Error('Ada gambar galeri melebihi 5 MB.');const form=new FormData();gallery.forEach(file=>form.append('images',file));await api(`/api/admin/products/${created.id}/images`,{method:'POST',body:form});}
      const digitalFiles=data.getAll('digitalFiles').filter(file=>file instanceof File&&file.size>0);
      if(digitalFiles.length){if(digitalFiles.length>10||digitalFiles.some(file=>file.size>50*1024*1024))throw new Error('Maksimal 10 file dan 50 MB per file.');const form=new FormData();form.append('productId',String(created.id));digitalFiles.forEach(file=>form.append('files',file));await api('/api/admin/delivery/files',{method:'POST',body:form});}
      const digitalDownloadUrl=String(data.get('digitalDownloadUrl')||'').trim();
      if(digitalDownloadUrl){await api('/api/admin/delivery/links',{method:'POST',body:JSON.stringify({productId:created.id,downloadUrl:digitalDownloadUrl,label:data.get('digitalLinkLabel')||''})});}
      const inventoryCodes=String(data.get('inventoryCodes')||'').trim();
      if(inventoryCodes){await api(`/api/admin/products/${created.id}/inventory/import`,{method:'POST',body:JSON.stringify({codes:inventoryCodes})});}
      toast('Produk berhasil disimpan.');
    });
    const modal=document.querySelector('.modal-backdrop');bindImagePreviews(modal);const nameInput=modal.querySelector('[name=name]');const slugInput=modal.querySelector('[name=slug]');let slugEdited=false;slugInput.addEventListener('input',()=>slugEdited=true);nameInput.addEventListener('input',()=>{if(!slugEdited)slugInput.value=slugText(nameInput.value);});modal.querySelector('[name=stockType]').addEventListener('change',event=>{const field=modal.querySelector('[data-stock-field]');field.style.display=event.target.value==='unlimited'?'none':'';});
  }

  async function openEditProductModal(id) {
    const [{products=[]},{categories=[]}]=await Promise.all([api('/api/admin/products'),api('/api/admin/categories')]);
    const p=products.find(product=>product.id===Number(id));if(!p)throw new Error('Produk tidak ditemukan.');
    const options=categories.map(category=>`<option value="${category.id}" ${p.category_id===category.id?'selected':''}>${escapeText(category.name)}</option>`).join('');
    showModal('Edit produk',`${field('Nama produk','name','text',p.name,'required maxlength="120"')}${field('Slug produk','slug','text',p.slug,'required maxlength="140"')}<div class="form-field"><label>Kategori</label><select class="admin-select" name="categoryId"><option value="">Tanpa kategori</option>${options}</select></div><div class="form-field"><label>Harga reguler (IDR)</label><input class="admin-input" name="priceCents" type="number" min="0" value="${p.price_cents}" required></div><div class="form-field"><label>Harga diskon (IDR)</label><input class="admin-input" name="discountPriceCents" type="number" min="0" value="${p.discount_price_cents??''}"></div><div class="form-field"><label>Tipe stok</label><select class="admin-select" name="stockType">${['manual','digital','unlimited'].map(type=>`<option value="${type}" ${(p.stock_type||'manual')===type?'selected':''}>${type}</option>`).join('')}</select></div><div class="form-field" data-stock-field><label>Jumlah stok</label><input class="admin-input" name="stockQuantity" type="number" min="0" value="${p.stock||0}" required></div><div class="form-field"><label>Status</label><select class="admin-select" name="status">${['draft','active','archived'].map(status=>`<option value="${status}" ${p.status===status?'selected':''}>${status==='active'?'Published':status}</option>`).join('')}</select></div><div class="form-field"><label>Product tier</label><select class="admin-select" name="tier">${['common','rare','epic','legendary'].map(type=>`<option value="${type}" ${(p.tier||'common')===type?'selected':''}>${type}</option>`).join('')}</select></div><div class="form-field"><label>Jenis delivery</label><select class="admin-select" name="deliveryType">${['file','license','voucher','manual'].map(type=>`<option value="${type}" ${p.delivery_type===type?'selected':''}>${type}</option>`).join('')}</select></div><div class="form-field full"><label>Deskripsi</label><textarea class="admin-textarea" name="description" maxlength="10000">${escapeText(p.description)}</textarea></div><label class="inline-check"><input type="checkbox" name="featured" ${p.featured?'checked':''}> Produk unggulan</label><label class="inline-check"><input type="checkbox" name="bestSeller" ${p.best_seller?'checked':''}> Best seller</label>${imagePreviewMarkup('Replace thumbnail / add gallery')}${digitalDeliveryMarkup()}`,async data=>{
      const body={name:data.get('name'),slug:data.get('slug'),categoryId:data.get('categoryId')||null,priceCents:Number(data.get('priceCents')),discountPriceCents:data.get('discountPriceCents')?Number(data.get('discountPriceCents')):null,stockType:data.get('stockType'),stockQuantity:Number(data.get('stockQuantity')||0),status:data.get('status'),tier:data.get('tier'),deliveryType:data.get('deliveryType'),description:data.get('description'),featured:data.get('featured')==='on',bestSeller:data.get('bestSeller')==='on',published:data.get('status')==='active'};
      if(!body.name.trim()||body.name.trim().length<2)throw new Error('Nama produk minimal 2 karakter.');if(!Number.isSafeInteger(body.priceCents)||body.priceCents<0)throw new Error('Harga reguler tidak valid.');if(body.discountPriceCents!==null&&body.discountPriceCents>=body.priceCents)throw new Error('Harga diskon harus lebih rendah dari harga reguler.');
      await api(`/api/admin/products/${id}`,{method:'PUT',body:JSON.stringify(body)});
      const thumbnail=data.get('thumbnail');if(thumbnail instanceof File&&thumbnail.size>0){if(thumbnail.size>5*1024*1024)throw new Error('Thumbnail melebihi 5 MB.');const form=new FormData();form.append('image',thumbnail);await api(`/api/admin/products/${id}/thumbnail`,{method:'POST',body:form});}
      const gallery=data.getAll('gallery').filter(file=>file instanceof File&&file.size>0);if(gallery.length){if(gallery.some(file=>file.size>5*1024*1024))throw new Error('Ada gambar galeri melebihi 5 MB.');const form=new FormData();gallery.forEach(file=>form.append('images',file));await api(`/api/admin/products/${id}/images`,{method:'POST',body:form});}
      const digitalFiles=data.getAll('digitalFiles').filter(file=>file instanceof File&&file.size>0);if(digitalFiles.length){if(digitalFiles.length>10||digitalFiles.some(file=>file.size>50*1024*1024))throw new Error('Maksimal 10 file dan 50 MB per file.');const form=new FormData();form.append('productId',String(id));digitalFiles.forEach(file=>form.append('files',file));await api('/api/admin/delivery/files',{method:'POST',body:form});}
      const digitalDownloadUrl=String(data.get('digitalDownloadUrl')||'').trim();if(digitalDownloadUrl){await api('/api/admin/delivery/links',{method:'POST',body:JSON.stringify({productId:id,downloadUrl:digitalDownloadUrl,label:data.get('digitalLinkLabel')||''})});}
      const inventoryCodes=String(data.get('inventoryCodes')||'').trim();if(inventoryCodes){await api(`/api/admin/products/${id}/inventory/import`,{method:'POST',body:JSON.stringify({codes:inventoryCodes})});}
      toast('Perubahan produk berhasil disimpan.');
    });
    const modal=document.querySelector('.modal-backdrop');bindImagePreviews(modal);modal.querySelector('[name=stockType]').addEventListener('change',event=>{modal.querySelector('[data-stock-field]').style.display=event.target.value==='unlimited'?'none':'';});
  }

  window.newProduct=openNewProductModal;
  window.editProduct=openEditProductModal;
})();
