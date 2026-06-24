# Stack Overflow 79433474 中文翻译

## 标题

`FileSystemWritableFileStream.write` 方法的性能问题

## 基本信息

- 来源: Stack Overflow
- 问题 ID: `79433474`
- 原始链接: <https://stackoverflow.com/questions/79433474/performance-problem-with-the-filesystemwritablefilestream-write-method>
- 提问者: `Triet Doan`
- 提问时间: `2025-02-12 14:42:05`
- 标签: `javascript`、`fileapi`、`native-file-system-api-js`

## 问题正文翻译

### 背景

我的 Web 应用有一个功能，是把用户机器上的文件从 A 复制到 B，**不是复制到 OPFS**。

目标位置 B 是一个挂载的 NFS，因此写入速度基本等于互联网上传速度。

文件大小范围从 `1 GB` 到 `200 GB` 不等。

下面是我的复制代码：

```js
// Source file
const file = await fileHandle.getFile();

// Destination
const fileDestination = await location.getFileHandle(file.name, { create: true });

const writable = await fileDestination.createWritable();
try {
  await writable.write(file);
  await writable.close();
}
catch (e) {
  console.error(e);
}
```

### 问题

我注意到，上面这段代码的复制速度明显慢于手动使用 `Ctrl + C` 和 `Ctrl + V` 复制文件。

它通常会慢 `2` 到 `10` 倍，而且速度会波动。

[`FileSystemWritableFileStream.write()`](https://developer.mozilla.org/en-US/docs/Web/API/FileSystemWritableFileStream/write) 的文档写道：

> 在流被关闭之前，不会把任何更改真正写入磁盘上的实际文件。通常会先写到一个临时文件。

这是否意味着：

- 当我调用 `write()` 时，它会先写到一个临时文件
- 当我关闭流时，再把这个临时文件移动到真正的目标位置

如果是这样，那么：

1. 这个临时文件在哪里？
2. 我怎样才能避免这个行为？能不能直接写到目标文件？

我还注意到，我也可以这样写：

```js
await file.stream().pipeTo(writable);
```

而不是使用 `FileSystemWritableFileStream.write()`。

但是我不确定这样做是否会有帮助。

## 已采纳答案翻译

提问者后来自己找到了性能差异的原因。

正如文档所说，更改并不是原地写入，而是写到一个临时文件中。

这个临时文件会在调用 [`FileSystemFileHandle.createWritable()`](https://developer.mozilla.org/en-US/docs/Web/API/FileSystemFileHandle/createWritable) 时，在目标位置被创建，并带有 `.crswap` 扩展名。

当流执行 `close()` 时，浏览器会扫描这个 `.crswap` 文件。

如果一切正常，这个临时文件才会变成真正的目标文件。

这个扫描过程确实会明显拖慢整个复制过程。

特别是当目标位置是一个挂载驱动器，比如 NFS 时，`close()` 需要更长时间才能执行完成。

这其实是一个[已知问题](https://issues.chromium.org/issues/40743502?pli=1)，但目前还没有解决方案。

## 简要结论

这篇问答的关键结论是：

- `FileSystemWritableFileStream.write()` 默认不是原地写入
- 浏览器会先在目标目录创建 `.crswap` 临时文件
- 在 `close()` 阶段还会进行扫描和最终替换
- 这个过程在远程挂载目录、NFS、网络盘这类场景下会带来明显性能损耗
- `pipeTo(writable)` 并不会改变这个底层写入模型

## 一句话摘要

`FileSystemWritableFileStream` 之所以比手动复制慢很多，不只是因为写入本身慢，更因为浏览器会先写 `.crswap` 临时文件并在 `close()` 时做扫描和替换，这在 NFS 等挂载目录上尤其昂贵。
