const weekdays = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];
const detailFormat = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

export function noteDateTitle({ createdAt, modifiedAt }: { createdAt: number; modifiedAt: number }) {
  return `创建时间: ${detailFormat.format(createdAt)}\n最后编辑时间: ${detailFormat.format(modifiedAt)}`;
}

export function dateLabel(timestamp: number) {
  const date = new Date(timestamp);
  return `${weekdays[date.getDay()]}, ${date.getMonth() + 1} 月 ${date.getDate()} 日`;
}
