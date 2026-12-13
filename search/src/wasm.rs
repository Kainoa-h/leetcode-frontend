use crate::{Index, Query, Vectors, load_model};
use model2vec_rs::model::StaticModel;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub struct SearchEngine {
    index: Index,
    semantic: Option<(StaticModel, Vectors)>,
}

fn js_error(error: impl ToString) -> JsValue {
    JsValue::from_str(&error.to_string())
}

#[wasm_bindgen]
impl SearchEngine {
    #[wasm_bindgen(constructor)]
    pub fn new(data_json: &str) -> Result<SearchEngine, JsValue> {
        let index = serde_json::from_str(data_json).map_err(js_error)?;
        Ok(Self {
            index,
            semantic: None,
        })
    }

    pub fn load_semantic(
        &mut self,
        tokenizer: &[u8],
        weights: &[u8],
        config: &[u8],
        vectors: &[u8],
    ) -> Result<(), JsValue> {
        let model = load_model(tokenizer, weights, config).map_err(js_error)?;
        let vectors = Vectors::from_bytes(vectors, model.dim(), self.index.documents.len())
            .map_err(js_error)?;
        self.semantic = Some((model, vectors));
        Ok(())
    }

    pub fn search(&self, request_json: &str) -> Result<String, JsValue> {
        let request: Query = serde_json::from_str(request_json).map_err(js_error)?;
        let semantic = self
            .semantic
            .as_ref()
            .map(|(model, vectors)| (model, vectors));
        serde_json::to_string(&self.index.search(request, semantic)).map_err(js_error)
    }

    pub fn concepts(&self) -> Result<String, JsValue> {
        serde_json::to_string(&self.index.concepts()).map_err(js_error)
    }
}
