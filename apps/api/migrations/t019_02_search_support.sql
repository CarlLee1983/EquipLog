-- t019_02：接單搜尋的比對規則。
-- 搜尋把字串正規化後做子字串比對：轉小寫並去掉連字號與空白，所以「0912-111」「rf400」能比對到「0912111」「RF-400」。
-- 規則只在資料庫定義一次，搜尋與「哪些設備命中」的排序都呼叫同一組函式。

CREATE FUNCTION app_search_normalize(p_text text) RETURNS text
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  AS $$ SELECT lower(regexp_replace(coalesce(p_text, ''), '[-[:space:]]', '', 'g')) $$;

-- 設備的搜尋欄位：種類、品牌、型號、品牌加型號、序號、店內位置、別名；p_term 須已正規化。
CREATE FUNCTION app_equipment_matches(
  p_category text, p_brand text, p_model text, p_serial text, p_location text, p_aliases text[], p_term text
) RETURNS boolean
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  AS $$ SELECT EXISTS (
    SELECT 1 FROM unnest(ARRAY[p_category, p_brand, p_model, concat_ws(' ', p_brand, p_model), p_serial, p_location] || p_aliases) AS f(value)
    WHERE strpos(app_search_normalize(f.value), p_term) > 0
  ) $$;
