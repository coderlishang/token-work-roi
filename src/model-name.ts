// 零依赖叶子模块：经 pricing.ts 进入浏览器 bundle，禁止导入 node 内建
export function canonicalModelName(model: string) {
  return /^glm-\d+[.-]\d+(?:-|$)/i.test(model)
    ? model.toLowerCase().replace(/^(glm-\d+)[.-](\d+)(?=-|$)/, '$1.$2')
    : model;
}

// 取不到 model_item_key 时按此模型归属(用户确认该来源一直只用它),换模型时同步修改。
export const DOUBAOWORK_MODEL = 'doubao-seed-2.1-lite';
