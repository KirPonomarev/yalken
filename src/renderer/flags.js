(() => {
  const qs = new URLSearchParams(window.location.search);
  // ?USE_TIPTAP=1  -> true
  window.__USE_TIPTAP = qs.get('USE_TIPTAP') === '1';
  window.__PRODUCT_PROFILE = qs.get('PRODUCT_PROFILE') === 'WRITER_LOCAL_V1'
    ? 'WRITER_LOCAL_V1'
    : ['WRITER_LOCAL_ATLAS_V2', 'WRITER_LOCAL_MANUAL_MAP_V3', 'WRITER_LOCAL_MANUAL_MAP_V4', 'WRITER_LOCAL_EXACT_ATLAS_V5', 'WRITER_LOCAL_ATLAS_EVIDENCE_REATTACHMENT_V6', 'WRITER_LOCAL_ATLAS_EXPLICIT_SUPPRESSION_V7', 'WRITER_LOCAL_ATLAS_READ_SURFACES_V8', 'WRITER_LOCAL_ATLAS_TEMPORAL_AUTHORING_V9', 'WRITER_LOCAL_ATLAS_ENTITY_CORRECTIONS_V10', 'WRITER_LOCAL_IDEA_MEANING_AUTHORING_V11', 'WRITER_LOCAL_SCENE_LANGUAGE_TAG_V12', 'WRITER_LOCAL_ATLAS_ASSOCIATIONS_V13', 'WRITER_LOCAL_ATLAS_GLOBAL_COMPOSITE_V14', 'WRITER_LOCAL_ATLAS_RANGE_LANGUAGE_V15', 'WRITER_LOCAL_ATLAS_PROJECT_LANGUAGE_V16', 'WRITER_LOCAL_ATLAS_AUTHOR_DECISIONS_V17', 'WRITER_LOCAL_ATLAS_READER_DISCLOSURE_V18', 'WRITER_LOCAL_REVISION_PASS_V19', 'WRITER_LOCAL_ATLAS_AUTHORED_ALTERNATIVE_V20', 'WRITER_LOCAL_ATLAS_STORY_EVENTS_V21'].includes(qs.get('PRODUCT_PROFILE')) ? qs.get('PRODUCT_PROFILE') : '';

  const applyWriterLocalPresentationCut = () => {
    if (window.__PRODUCT_PROFILE !== 'WRITER_LOCAL_V1') return;
    document.body.dataset.productProfile = 'WRITER_LOCAL_V1';
    const selectors = [
      '[data-mode="plan"]',
      '[data-mode="review"]',
      '[data-right-tab="comments"]',
      '[data-right-tab="atlas"]',
      '[data-toolbar-item-key="review-comment"]',
      '[data-atlas-reachability-opener]',
    ];
    for (const element of document.querySelectorAll(selectors.join(','))) {
      element.hidden = true;
      element.disabled = true;
      element.tabIndex = -1;
      element.setAttribute('aria-hidden', 'true');
      element.style.setProperty('display', 'none', 'important');
    }
  };

  const applyWriterAtlasPresentationCut = () => {
    if (!['WRITER_LOCAL_ATLAS_V2', 'WRITER_LOCAL_MANUAL_MAP_V3', 'WRITER_LOCAL_MANUAL_MAP_V4', 'WRITER_LOCAL_EXACT_ATLAS_V5', 'WRITER_LOCAL_ATLAS_EVIDENCE_REATTACHMENT_V6', 'WRITER_LOCAL_ATLAS_EXPLICIT_SUPPRESSION_V7', 'WRITER_LOCAL_ATLAS_READ_SURFACES_V8', 'WRITER_LOCAL_ATLAS_TEMPORAL_AUTHORING_V9', 'WRITER_LOCAL_ATLAS_ENTITY_CORRECTIONS_V10', 'WRITER_LOCAL_IDEA_MEANING_AUTHORING_V11', 'WRITER_LOCAL_SCENE_LANGUAGE_TAG_V12', 'WRITER_LOCAL_ATLAS_ASSOCIATIONS_V13', 'WRITER_LOCAL_ATLAS_GLOBAL_COMPOSITE_V14', 'WRITER_LOCAL_ATLAS_RANGE_LANGUAGE_V15', 'WRITER_LOCAL_ATLAS_PROJECT_LANGUAGE_V16', 'WRITER_LOCAL_ATLAS_AUTHOR_DECISIONS_V17', 'WRITER_LOCAL_ATLAS_READER_DISCLOSURE_V18', 'WRITER_LOCAL_REVISION_PASS_V19', 'WRITER_LOCAL_ATLAS_AUTHORED_ALTERNATIVE_V20', 'WRITER_LOCAL_ATLAS_STORY_EVENTS_V21'].includes(window.__PRODUCT_PROFILE)) return;
    document.body.dataset.productProfile = window.__PRODUCT_PROFILE;
    const selectors = [
      '[data-mode="plan"]',
      '[data-mode="review"]',
      '[data-right-tab="comments"]',
      '[data-toolbar-item-key="review-comment"]',
      '[data-atlas-reachability-opener]',
    ];
    for (const element of document.querySelectorAll(selectors.join(','))) {
      element.hidden = true;
      element.disabled = true;
      element.tabIndex = -1;
      element.setAttribute('aria-hidden', 'true');
      element.style.setProperty('display', 'none', 'important');
    }
  };

  applyWriterLocalPresentationCut();
  document.addEventListener('DOMContentLoaded', applyWriterLocalPresentationCut, { once: true });
  applyWriterAtlasPresentationCut();
  document.addEventListener('DOMContentLoaded', applyWriterAtlasPresentationCut, { once: true });
  console.log('[flags] __USE_TIPTAP =', window.__USE_TIPTAP);
})();
