import fs from "fs/promises";
import path from "path";
import { pipeline } from "stream/promises";
import * as submissionService from "./submission.service.js";
import * as r2Service from "../../services/r2.service.js";
import { logger } from "../../utils/logger.js";
import {
  buildPaginationMeta,
  sendCreated,
  sendSuccess,
} from "../../utils/apiResponse.js";
import ApiError from "../../utils/ApiError.js";
import { ERROR_CODES } from "../../constants/errorCodes.js";

// POST /:submissionId/upload
export const uploadSubmissionFile = async (req, res) => {
  if (!req.file) {
    throw ApiError.badRequest(
      "Project file is required",
      ERROR_CODES.FILE_REQUIRED,
    );
  }

  const contestantId = req.user.id;
  const { submissionId } = req.params;

  let file;
  try {
    const submission = await submissionService.verifyOwnership(submissionId, contestantId);

    file = await submissionService.uploadZipForSubmission({
      submission,
      tempFilePath: req.file.path,
      originalFileName: req.file.originalname,
      mimeType: "application/zip",
    });
  } catch (err) {
    await fs.unlink(req.file.path).catch(() => {});
    throw err;
  }

  return sendCreated(res, {
    fileId: file._id,
    originalFileName: file.originalFileName,
  });
};

export const createSubmission = async (req, res) => {
  const submission = await submissionService.createSubmission({
    contestant: req.user.id,
    title: req.body.title,
    description: req.body.description,
    liveUrl: req.body.liveUrl,
  });
  return sendCreated(res, {
    id: submission.id,
    title: submission.title,
    status: submission.status,
  });
};

export const listSubmissions = async (req, res) => {
  const { page, limit } = req.query;
  const { items, total } = await submissionService.listSubmissionsForUser(req.query, req.user);
  return sendSuccess(res, { submissions: items }, {
    meta: buildPaginationMeta({ page, limit, total }),
  });
};

export const listMySubmissions = async (req, res) => {
  const { page, limit } = req.query;
  const { items, total } = await submissionService.listSubmissions({
    ...req.query,
    contestant: req.user.id,
  });
  return sendSuccess(res, { submissions: items }, {
    meta: buildPaginationMeta({ page, limit, total }),
  });
};

export const getSubmission = async (req, res) => {
  const submission = await submissionService.getSubmissionForViewer(req.params.submissionId, req.user);
  return sendSuccess(res, { submission });
};

export const updateSubmission = async (req, res) => {
  const submission = await submissionService.updateSubmission(
    req.params.submissionId,
    req.user.id,
    req.body,
  );
  return sendSuccess(res, { submission });
};

export const updateSubmissionStatus = async (req, res) => {
  const submission = await submissionService.updateSubmissionStatus(
    req.params.submissionId,
    req.body.status,
    req.user,
  );
  return sendSuccess(res, { submission });
};

const buildContentDisposition = (fileName) => {
  const cleaned = String(fileName || "project.zip").replace(/[\r\n]/g, "").trim() || "project.zip";
  const asciiFallback = cleaned.replace(/[^\x20-\x7E]|["\\]/g, "_") || "project.zip";
  const encodedUtf8 = encodeURIComponent(cleaned).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`;
};

const setZipDownloadHeaders = (res, fileName, contentLength) => {
  res.setHeader("Content-Type", "application/zip");
  res.setHeader("Content-Disposition", buildContentDisposition(fileName));
  if (contentLength != null) res.setHeader("Content-Length", contentLength);
};

// GET /:submissionId/download
export const downloadSubmissionFile = async (req, res, next) => {
  const { submissionId } = req.params;

  await submissionService.getSubmissionForViewer(submissionId, req.user);
  const file = await submissionService.getLatestUploadedFile(submissionId);

  const safeFileName = file.originalFileName || "project.zip";
  let r2Error = null;
  let r2NotFound = false;

  // Stream from Cloudflare R2 if available
  if (file.storageKey && (file.storageType === "r2" || r2Service.isR2Configured())) {
    let r2Download = null;
    try {
      r2Download = await r2Service.downloadStreamFromR2(file.storageKey);
    } catch (err) {
      r2Error = err;
      r2NotFound =
        err?.name === "NoSuchKey" ||
        err?.name === "NotFound" ||
        err?.$metadata?.httpStatusCode === 404;
      logger.warn(`[download] Failed to stream from R2 (${err.message}), falling back to disk`);
    }

    if (r2Download?.stream) {
      setZipDownloadHeaders(res, safeFileName, r2Download.contentLength);
      try {
        await pipeline(r2Download.stream, res);
      } catch (streamErr) {
        if (
          streamErr?.code === "ERR_STREAM_PREMATURE_CLOSE" ||
          req.aborted ||
          res.writableEnded
        ) {
          logger.debug(`[download] Client aborted download for submission ${submissionId}`);
          return;
        }
        logger.error(`[download] R2 stream failed for ${file.storageKey}: ${streamErr.message}`);
        if (!res.headersSent) {
          throw new ApiError(
            503,
            ERROR_CODES.STORAGE_UNAVAILABLE,
            "Failed to retrieve file from cloud storage. Please try again later.",
          );
        }
        if (!res.destroyed) res.destroy();
      }
      return;
    }
  }

  // Guard against missing file on disk (e.g. after container restart/redeploy on ephemeral hosts)
  const resolvedPath = file.storagePath ? path.resolve(file.storagePath) : null;
  let diskAccessible = false;
  if (resolvedPath) {
    try {
      await fs.access(resolvedPath);
      diskAccessible = true;
    } catch {
      diskAccessible = false;
    }
  }

  if (!diskAccessible) {
    if (r2Error && !r2NotFound) {
      throw new ApiError(
        503,
        ERROR_CODES.STORAGE_UNAVAILABLE,
        "Failed to retrieve file from cloud storage. Please try again later.",
      );
    }
    throw ApiError.notFound("File no longer exists on server storage. The submission file may need to be re-uploaded.");
  }

  setZipDownloadHeaders(res, safeFileName);
  return res.sendFile(resolvedPath, (err) => {
    if (!err) return;
    if (!res.headersSent) return next(err);
    if (err.code !== "ECONNABORTED" && err.code !== "ECANCELED") {
      logger.error(`[download] Disk sendFile failed for ${resolvedPath}: ${err.message}`);
    }
    if (!res.destroyed) res.destroy();
  });
};

// GET /:submissionId/structure
export const getProjectStructure = async (req, res) => {
  const { submissionId } = req.params;
  const structure = await submissionService.getSubmissionProjectStructure(
    submissionId,
    req.user,
  );
  return sendSuccess(res, { projectStructure: structure });
};

// GET /:submissionId/files/*
export const getFileContent = async (req, res) => {
  const { submissionId } = req.params;
  // The file path comes as a wildcard param (everything after /files/)
  const filePath = req.params[0];

  if (!filePath) {
    throw ApiError.badRequest("File path is required");
  }

  const result = await submissionService.getSubmissionFileContent(
    submissionId,
    filePath,
    req.user,
  );
  return sendSuccess(res, result);
};

// DELETE /:submissionId/files — remove all uploaded files, revert to draft
export const deleteSubmissionFiles = async (req, res) => {
  const { submissionId } = req.params;
  const submission = await submissionService.deleteSubmissionFiles(
    submissionId,
    req.user.id,
  );
  return sendSuccess(res, { submission });
};

// DELETE /:submissionId — cascade delete submission + all files (admin only)
export const deleteSubmissionRecord = async (req, res) => {
  const { submissionId } = req.params;
  await submissionService.deleteSubmission(submissionId);
  return sendSuccess(res, { message: 'Submission deleted' });
};
