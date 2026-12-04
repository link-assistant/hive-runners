// Only the inventoried consumers' asynchronous create/extract calls are supported.
const { Writable } = require('node:stream');
const { TransformStream } = require('node:stream/web');
const tar = require('tar-modern');

function validate(options, allowed, extra) {
  if (!options || typeof options !== 'object' || extra.length) {
    throw new TypeError('Unsupported tar adapter arguments');
  }
  for (const key of Object.keys(options)) {
    if (!allowed.includes(key)) {
      throw new TypeError(`Unsupported tar adapter option: ${key}`);
    }
  }
}

module.exports.create = (options, files, ...extra) => {
  validate(options, ['file', 'cwd', 'portable', 'prefix', 'gzip'], extra);
  if (typeof options.file !== 'string' || !Array.isArray(files)) {
    throw new TypeError('Tar adapter creation requires a file and path list');
  }
  return tar.create(options, files);
};

module.exports.extract = (options, ...extra) => {
  validate(
    options,
    ['file', 'cwd', 'strip', 'filter', 'onwarn', 'strict'],
    extra
  );
  if (options.file !== undefined) {
    return tar.extract(options);
  }

  // node-gyp pipelines a Node stream into tar 7's extractor. tar 8 takes a
  // web stream instead. Keep backpressure and delay finish until extraction
  // completes; a mere Writable.fromWeb() would finish before disk writes do.
  const body = new TransformStream();
  const writer = body.writable.getWriter();
  const extraction = tar.extract({ ...options, input: body.readable });
  const sink = new Writable({
    write(chunk, encoding, callback) {
      writer.write(chunk).then(() => callback(), callback);
    },
    final(callback) {
      writer
        .close()
        .then(() => extraction)
        .then(() => callback(), callback);
    },
    destroy(error, callback) {
      writer.abort(error).catch(() => {});
      extraction.then(
        () => callback(error),
        () => callback(error)
      );
    },
  });
  extraction.catch((error) => sink.destroy(error));
  return sink;
};
