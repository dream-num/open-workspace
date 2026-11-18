// Keys are the English source text. Menu names follow Google's Simplified Chinese interface.
const messages: Record<string, string> = {
  // Shell
  "Back to files": "返回文件列表", "File name": "文件名", "Add star": "加星标", "Remove star": "移除星标",
  "Saved locally": "已保存到本地", "Saving…": "正在保存…", "Retry save": "重试保存", "Download snapshot": "下载快照",
  "Menu bar": "菜单栏", "Editing toolbar": "编辑工具栏", "Editor could not load": "编辑器加载失败", "Try again": "重试",
  "Opening": "正在打开", "Copy of": "副本 -", "Document": "文档", "Spreadsheet": "表格", "Presentation": "演示文稿",
  "This action is unavailable for the current selection.": "当前选区无法执行此操作。",
  "Needs a Univer plugin that is not installed yet": "需要尚未安装的 Univer 插件",
  "Available once the server is connected": "接入服务端后可用", "Available from the file list": "请在文件列表中操作",
  "Planned for a later step": "计划在后续步骤实现", "Not supported by the Univer SDK yet": "Univer SDK 暂不支持",
  // Menu bar
  "File": "文件", "Edit": "编辑", "View": "查看", "Insert": "插入", "Format": "格式", "Data": "数据", "Tools": "工具",
  "Help": "帮助", "Slide": "幻灯片", "Arrange": "排列",
  // File
  "New": "新建", "Open": "打开", "Import": "导入", "Make a copy": "建立副本", "Share": "共享", "Download": "下载",
  "Univer snapshot (.univer.json)": "Univer 快照 (.univer.json)", "Comma-separated values (.csv)": "逗号分隔值 (.csv)",
  "Rename": "重命名", "Move": "移动", "Move to trash": "移至回收站", "Version history": "版本历史记录",
  "Language": "语言", "Print": "打印",
  // Edit
  "Undo": "撤消", "Redo": "重做", "Cut": "剪切", "Copy": "复制", "Paste": "粘贴", "Paste special": "选择性粘贴",
  "Values only": "仅粘贴值", "Format only": "仅粘贴格式", "Delete": "删除", "Values": "值",
  "Selected rows": "所选行", "Selected columns": "所选列", "Cells and shift up": "单元格并上移",
  "Cells and shift left": "单元格并左移", "Notes": "备注", "Find and replace": "查找和替换", "Select all": "全选",
  // View
  "Show": "显示", "Formula bar": "编辑栏", "Gridlines": "网格线", "Formulas": "公式", "Protected ranges": "受保护的范围",
  "Freeze": "冻结", "No rows": "不冻结行", "1 row": "1 行", "2 rows": "2 行", "No columns": "不冻结列",
  "1 column": "1 列", "2 columns": "2 列", "Up to current cell": "到当前单元格", "Group": "分组", "Comments": "评论",
  "Zoom": "缩放", "Full screen": "全屏", "Slideshow": "放映幻灯片", "Show ruler": "显示标尺",
  // Insert
  "Cells": "单元格", "Insert cells and shift right": "插入单元格并右移", "Insert cells and shift down": "插入单元格并下移",
  "Rows": "行", "Insert 1 row above": "在上方插入 1 行", "Insert 1 row below": "在下方插入 1 行",
  "Columns": "列", "Insert 1 column left": "在左侧插入 1 列", "Insert 1 column right": "在右侧插入 1 列",
  "Sheet": "工作表", "Tables": "表格", "Chart": "图表", "Pivot table": "数据透视表", "Image": "图片", "Drawing": "绘图",
  "Function": "函数", "More functions": "更多函数", "Link": "链接", "Checkbox": "复选框", "Dropdown": "下拉列表",
  "Comment": "评论", "Note": "备注", "Table": "表格", "Table (3 × 3)": "表格 (3 × 3)", "Horizontal line": "水平线",
  "Text box": "文本框", "Shape": "形状", "New slide": "新建幻灯片",
  // Format
  "Theme": "主题", "Number": "数字", "Automatic": "自动", "Plain text": "纯文本", "Percent": "百分比",
  "Scientific": "科学计数", "Currency": "货币", "Date": "日期", "Time": "时间", "Date time": "日期时间",
  "Text": "文本", "Bold": "粗体", "Italic": "斜体", "Underline": "下划线", "Strikethrough": "删除线",
  "Superscript": "上标", "Subscript": "下标", "Alignment": "对齐", "Left": "左对齐", "Center": "居中", "Right": "右对齐",
  "Justified": "两端对齐", "Top": "顶端对齐", "Middle": "垂直居中", "Bottom": "底端对齐", "Wrapping": "换行",
  "Overflow": "溢出", "Wrap": "自动换行", "Clip": "截断", "Rotation": "旋转", "None": "无", "Tilt up": "向上倾斜",
  "Tilt down": "向下倾斜", "Rotate up": "向上旋转", "Rotate down": "向下旋转", "Font size": "字号",
  "Merge cells": "合并单元格", "Merge all": "全部合并", "Merge vertically": "垂直合并", "Merge horizontally": "水平合并",
  "Unmerge": "取消合并", "Convert to table": "转换为表格", "Conditional formatting": "条件格式",
  "Alternating colors": "交替颜色", "Clear formatting": "清除格式", "Paragraph styles": "段落样式",
  "Normal text": "普通文本", "Title": "标题", "Heading 1": "标题 1", "Heading 2": "标题 2", "Heading 3": "标题 3",
  "Align & indent": "对齐和缩进", "Bullets & numbering": "项目符号和编号", "Numbered list": "编号列表",
  "Bulleted list": "项目符号列表", "Checklist": "核对清单",
  // Data, tools, help
  "Sort sheet": "对工作表排序", "Sort range": "对范围排序", "Create a filter": "创建过滤器",
  "Create filter view": "创建过滤视图", "Add a slicer": "添加切片器", "Protect sheets and ranges": "保护工作表和范围",
  "Named ranges": "命名范围", "Data validation": "数据验证", "Split text to columns": "将文本拆分为列",
  "Spelling": "拼写检查", "Notification settings": "通知设置", "Accessibility": "无障碍", "Word count": "字数统计",
  "Univer documentation": "Univer 文档", "Keyboard shortcuts": "键盘快捷键",
  // Slides
  "Duplicate slide": "复制幻灯片", "Delete slide": "删除幻灯片", "Apply layout": "应用版式", "Order": "排列顺序",
  "Align": "对齐", "Present": "放映",
  // Toolbar
  "Number format": "数字格式", "Font family": "字体", "Font": "字体", "Size": "字号", "Text color": "文字颜色",
  "Color": "颜色", "Black": "黑色", "Forest": "墨绿", "Blue": "蓝色", "Red": "红色", "Fill color": "填充颜色",
  "Fill": "填充", "Light yellow": "浅黄", "Light green": "浅绿", "Light blue": "浅蓝", "Light red": "浅红",
  "All borders": "所有边框", "Align left": "左对齐", "Align center": "居中对齐", "Align right": "右对齐",
  "Align justify": "两端对齐", "Wrap text": "自动换行", "Paragraph style": "段落样式", "Paragraph": "段落",
};

export default messages;
