# YOLO11n model cache

Model files are downloaded on server startup from pinned sources and verified by SHA-256 before ONNX Runtime loads them. ONNX model files are intentionally excluded from Git; deployments need outbound HTTPS access to fetch them on first startup.

- Model: YOLO11n, COCO 80-class object detector, static `1×3×640×640` FP32 input and raw `1×84×8400` output
- Export: `yolo11n_640.onnx` from [vitorsalomao/yolo11n-onnx](https://huggingface.co/vitorsalomao/yolo11n-onnx/tree/f6e6632dd00304494343d672b093bd0e9ee99a47), which documents that it was exported with Ultralytics 8.4.208 from the official `Ultralytics/YOLO11` `yolo11n.pt` weights without changing the weights
- Pinned revision: `f6e6632dd00304494343d672b093bd0e9ee99a47`
- SHA-256: `1d49fd53d95a9793ddb9712095e08bb74f9511d8be216d21bf89bc3f9643a365`
- License: AGPL-3.0, as identified by the export repository; see the [GNU license text](https://www.gnu.org/licenses/agpl-3.0.txt).

YOLO person detections are visual object detections, not identity recognition. Automatically generated candidate alerts remain pending human review.

## YuNet face detector

- Model: YuNet `face_detection_yunet_2023mar.onnx`, FP32 input `1×3×640×640`, with 5 facial landmarks.
- Official source: [OpenCV Zoo YuNet](https://github.com/opencv/opencv_zoo/tree/main/models/face_detection_yunet).
- Pinned source revision: `f12e12798e8314f7c074a6656816c048dcc95b7a`.
- SHA-256: `8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4`.
- License: MIT. Include the [model directory license](https://github.com/opencv/opencv_zoo/blob/f12e12798e8314f7c074a6656816c048dcc95b7a/models/face_detection_yunet/LICENSE) when redistributing.

## SFace face embedding model

- Model: SFace `face_recognition_sface_2021dec.onnx`, FP32 input `1×3×112×112`, 128-dimensional output; aligned with the detector's five landmarks.
- Official source: [OpenCV Zoo SFace](https://github.com/opencv/opencv_zoo/tree/main/models/face_recognition_sface).
- Pinned source revision: `ba91a3b91d00d76e86540d4013f944bd6b514e39`.
- SHA-256: `0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79`.
- License: Apache-2.0. Include the [model directory license](https://github.com/opencv/opencv_zoo/blob/ba91a3b91d00d76e86540d4013f944bd6b514e39/models/face_recognition_sface/LICENSE) when redistributing.

These model licenses permit commercial use subject to their notices and terms; they do not establish rights to every training dataset or waive biometric privacy obligations. Do not interpret an embedding cosine-similarity score as accuracy or proof of identity.
