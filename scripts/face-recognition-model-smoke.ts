import sharp from "sharp";
import {
  enrollFaceReference,
  initializeFaceRecognitionModels,
  inferFaceForPerson,
  smokeTestSFaceInference,
} from "../server/face-recognition";
import { initializeYoloModel } from "../server/yolo";

const blankFrame = await sharp({
  create: {
    width: 640,
    height: 480,
    channels: 3,
    background: { r: 96, g: 96, b: 96 },
  },
}).jpeg({ quality: 82 }).toBuffer();

await Promise.all([initializeYoloModel(), initializeFaceRecognitionModels()]);
await smokeTestSFaceInference();
const result = await inferFaceForPerson("VisionBox-Smoke", blankFrame, {
  trackId: "#TRK-999",
  bbox: [0.1, 0.05, 0.8, 0.9],
});
if (result !== null) throw new Error("A blank image unexpectedly produced a face embedding.");

let enrollmentRejected = false;
try {
  await enrollFaceReference(blankFrame);
} catch (error) {
  enrollmentRejected = error instanceof Error && error.message.includes("no clear detectable face");
}
if (!enrollmentRejected) throw new Error("Enrollment did not reject a photo without a detectable face.");

console.log("YOLO11n and YuNet loaded, SFace returned a finite 128-D vector, and blank-frame/enrollment rejection passed.");
