/** Interactive source installer controls. The names and descriptions of options come from each module's manifest. */
interface MenuWords {
  title: string;
  core: string;
  optional: string;
  keys: string;
  planned: string;
  needs: string;
  kept: string;
  summary(count: number, total: number): string;
  covers: string;
}

export const featureMenuMessages = {
  "en-US": {
    title: "Choose the features of this workspace", core: "Always installed", optional: "Optional (all installed unless left out)",
    keys: "↑↓ move · space choose · a all or none · enter confirm · esc keep as it was", planned: "planned", needs: "needs",
    kept: "Nothing changed.", summary: (count, total) => `${count} of ${total} features installed. Change them with pnpm features.`,
    covers: "Optional file cover service (off by default):",
  },
  "zh-CN": {
    title: "选择这个工作区要安装的功能", core: "必装", optional: "可选（默认全部安装）",
    keys: "↑↓ 移动 · 空格 选择/取消 · a 全选/全不选 · 回车 确认 · Esc 保持原样", planned: "规划中", needs: "需要",
    kept: "未作更改。", summary: (count, total) => `已安装 ${count}/${total} 项功能。之后可用 pnpm features 修改。`,
    covers: "可选的文件封面服务（默认关闭）：",
  },
  "zh-TW": {
    title: "請選擇要為這個工作區安裝的功能", core: "一律安裝", optional: "選用（預設全部安裝）",
    keys: "↑↓ 移動 · 空白鍵 勾選 · a 全選或全不選 · Enter 確認 · Esc 保留原設定", planned: "規劃中", needs: "需要",
    kept: "未變更設定。", summary: (count, total) => `已安裝 ${count}/${total} 項功能。之後可用 pnpm features 變更。`,
    covers: "選用的檔案封面服務（預設關閉）：",
  },
  "ja-JP": {
    title: "このワークスペースにインストールする機能を選択", core: "常にインストール", optional: "任意（既定ではすべて選択）",
    keys: "↑↓ 移動 · スペース 選択切替 · a 全選択・解除 · Enter 確定 · Esc 変更せず終了", planned: "計画中", needs: "必要な機能",
    kept: "変更はありません。", summary: (count, total) => `${total} 件中 ${count} 件の機能をインストールしました。pnpm features で変更できます。`,
    covers: "任意のファイル表紙サービス（既定ではオフ）：",
  },
  "ko-KR": {
    title: "워크스페이스에 설치할 기능 선택", core: "항상 설치", optional: "선택 기능(기본값은 모두 설치)",
    keys: "↑↓ 이동 · 스페이스 선택 · a 전체 선택/해제 · Enter 확인 · Esc 변경 취소", planned: "계획 중", needs: "필요한 기능",
    kept: "변경 사항이 없습니다.", summary: (count, total) => `기능 ${total}개 중 ${count}개를 설치했습니다. pnpm features로 변경할 수 있습니다.`,
    covers: "파일 표지 서비스(선택 사항, 기본적으로 꺼짐):",
  },
  "de-DE": {
    title: "Funktionen für diesen Arbeitsbereich auswählen", core: "Immer installiert", optional: "Optional (standardmäßig alle ausgewählt)",
    keys: "↑↓ navigieren · Leertaste auswählen · a alle/keine · Enter bestätigen · Esc verwerfen", planned: "geplant", needs: "benötigt",
    kept: "Keine Änderungen.", summary: (count, total) => `${count} von ${total} Funktionen installiert. Änderungen mit pnpm features.`,
    covers: "Optionaler Dienst für Dateivorschaubilder (standardmäßig aus):",
  },
  "fr-FR": {
    title: "Choisissez les fonctionnalités de cet espace de travail", core: "Toujours installées", optional: "Facultatives (toutes sélectionnées par défaut)",
    keys: "↑↓ déplacer · espace cocher · a tout ou rien · Entrée confirmer · Échap annuler", planned: "prévu", needs: "nécessite",
    kept: "Aucune modification.", summary: (count, total) => `${count} fonctionnalités installées sur ${total}. Pour modifier ce choix, lancez pnpm features.`,
    covers: "Service facultatif de vignettes de fichiers (désactivé par défaut) :",
  },
  "es-ES": {
    title: "Elige las funciones de este espacio de trabajo", core: "Siempre instaladas", optional: "Opcionales (todas seleccionadas por defecto)",
    keys: "↑↓ mover · espacio marcar · a todas o ninguna · Intro confirmar · Esc cancelar", planned: "prevista", needs: "requiere",
    kept: "Sin cambios.", summary: (count, total) => `Se han instalado ${count} de ${total} funciones. Puedes cambiarlas con pnpm features.`,
    covers: "Servicio opcional de portadas de archivos (desactivado por defecto):",
  },
  "pt-BR": {
    title: "Escolha os recursos deste espaço de trabalho", core: "Sempre instalados", optional: "Opcionais (todos selecionados por padrão)",
    keys: "↑↓ mover · espaço marcar · a todos ou nenhum · Enter confirmar · Esc cancelar", planned: "planejado", needs: "requer",
    kept: "Nenhuma alteração.", summary: (count, total) => `${count} de ${total} recursos instalados. Para alterar, execute pnpm features.`,
    covers: "Serviço opcional de capas de arquivos (desativado por padrão):",
  },
  "ar-SA": {
    title: "اختر ميزات مساحة العمل", core: "تُثبّت دائمًا", optional: "اختيارية (تُثبّت كلها افتراضيًا)",
    keys: "↑↓ للتنقل · المسافة للتحديد · a للكل أو لا شيء · Enter للتأكيد · Esc للإلغاء", planned: "قيد التخطيط", needs: "يتطلب",
    kept: "لم يتغير شيء.", summary: (count, total) => `الميزات المثبّتة: ${count} من ${total}. لتغييرها شغّل \u2068pnpm features\u2069.`,
    covers: "خدمة أغلفة الملفات الاختيارية (معطّلة افتراضيًا):",
  },
} satisfies Record<string, MenuWords>;
