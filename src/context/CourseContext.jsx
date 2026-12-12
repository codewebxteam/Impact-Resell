import React, {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  useRef,
} from "react";
import { useAuth } from "./AuthContext";
import { useAgency } from "./AgencyContext";
import {
  doc,
  setDoc,
  updateDoc,
  onSnapshot,
  addDoc,
  collection,
  Timestamp,
  getDoc,
  getDocs,
} from "firebase/firestore"; // [FIX] Added getDoc
import { db } from "../firebase/config";
import {
  createOrder,
  updateCourseProgress as updateOrderProgress,
} from "../firebase/orders.service";

const CourseContext = createContext();

export const useCourse = () => useContext(CourseContext);

export const CourseProvider = ({ children }) => {
  const { currentUser, userData } = useAuth();
  const { isPartner: isPartnerSite, agency, isMainSite } = useAgency();
  const [enrolledCourses, setEnrolledCourses] = useState([]);
  const updateTimeoutRef = useRef(null);

  // Helper to strictly check if the LOGGED-IN USER has partner privileges
  // (Prevents new student registrations from being mistakenly treated as partners)
  const checkIsPartnerUser = async () => {
    if (userData?.role === "partner" || userData?.isReseller === true) {
      return true;
    }
    const emailLower = (currentUser?.email || "").toLowerCase().trim();
    if (emailLower) {
      try {
        const resellerSnap = await getDoc(doc(db, "allowedResellers", emailLower));
        if (resellerSnap.exists()) {
          const resData = resellerSnap.data();
          if (
            resData?.accessType === "partnership" ||
            resData?.isPartner === true ||
            resData?.role === "partner"
          ) {
            return true;
          }
        }
      } catch (e) {
        console.warn("Could not check partner status from allowedResellers:", e);
      }
    }
    return false;
  };

  const resolveBundleCourses = async (coursesData = [], isPartnerUser = false) => {
    const hasBundle = (coursesData || []).some((c) => c.courseId === "bundle");
    const hasEnrolledCourses = Array.isArray(coursesData) && coursesData.length > 0;
    if (!hasBundle && !isPartnerUser && !hasEnrolledCourses) return coursesData;

    try {
      const coursesSnap = await getDocs(collection(db, "courseVideos"));
      let allCourses = coursesSnap.docs.map((doc) => ({ id: doc.id, ...doc.data() }));

      if (isMainSite) {
        allCourses = allCourses.filter((c) => !c.partnerId || c.partnerId === "admin");
      } else {
        allCourses = allCourses.filter(
          (c) => !c.partnerId || c.partnerId === "admin" || c.partnerId === agency?.id
        );
      }

      const courseMap = new Map(allCourses.map((c) => [c.id, c]));

      const extractSafeLectures = (c) => {
        if (c?.lectures && Array.isArray(c.lectures) && c.lectures.length > 0) {
          return c.lectures;
        }
        if (c?.videoId) {
          return [{ id: Date.now(), videoId: c.videoId, title: c.title, url: c.url || "" }];
        }
        return [];
      };

      // If user only has individual courses (not bundle / not partner), sync their lectures from live courseVideos
      if (!hasBundle && !isPartnerUser) {
        return (coursesData || []).map((ec) => {
          const liveCourse = courseMap.get(ec.courseId);
          if (!liveCourse) return ec;
          const liveLectures = extractSafeLectures(liveCourse);
          return {
            ...ec,
            title: liveCourse.title ? String(liveCourse.title) : ec.title,
            image: liveCourse.image || liveCourse.thumbnail || ec.image,
            lectures: liveLectures.length > 0 ? liveLectures : ec.lectures,
          };
        });
      }

      const dynamicCourses = allCourses.map((c) => {
        const existing = (coursesData || []).find((ec) => ec.courseId === c.id);
        const safeLectures = extractSafeLectures(c);
        if (existing) {
          return {
            ...existing,
            title: c.title ? String(c.title) : existing.title,
            image: c.image || c.thumbnail || existing.image,
            lectures: safeLectures.length > 0 ? safeLectures : existing.lectures,
          };
        }

        return {
          courseId: c.id,
          title: String(c.title || "Untitled Course"),
          image: String(c.image || c.thumbnail || ""),
          instructor: String(c.instructor || "Unknown"),
          progress: 0,
          status: "in-progress",
          enrolledAt: new Date().toISOString(),
          lastAccessed: new Date().toISOString(),
          videoProgress: 0,
          totalDuration: String(c.duration || "Self Paced"),
          watchedDuration: 0,
          price: String(c.price || "499"),
          category: String(c.category || "General"),
          lectures: safeLectures,
          rating: Number(c.rating || 0),
          level: String(c.level || "Beginner"),
        };
      });

      const bundleItem = (coursesData || []).find((c) => c.courseId === "bundle");
      return bundleItem ? [...dynamicCourses, bundleItem] : dynamicCourses;
    } catch (err) {
      console.error("Failed to dynamically load bundle courses", err);
      return coursesData;
    }
  };

  useEffect(() => {
    let isCancelled = false;

    if (currentUser) {
      const docRef = doc(db, "enrolledCourses", currentUser.uid);

      const unsubscribe = onSnapshot(docRef, async (docSnap) => {
        const isPartnerUser = await checkIsPartnerUser();
        if (isCancelled) return;
        if (docSnap.exists()) {
          const coursesData = docSnap.data().courses || [];
          const resolvedData = await resolveBundleCourses(coursesData, isPartnerUser);
          if (!isCancelled) setEnrolledCourses(resolvedData);
        } else if (isPartnerUser) {
          const resolvedData = await resolveBundleCourses([], isPartnerUser);
          if (!isCancelled) setEnrolledCourses(resolvedData);
        } else {
          if (!isCancelled) setEnrolledCourses([]);
        }
      });

      return () => {
        isCancelled = true;
        unsubscribe();
      };
    } else {
      setEnrolledCourses([]);
      return () => {
        isCancelled = true;
      };
    }
  }, [currentUser, userData, isMainSite, agency?.id]);

  const loadEnrolledCourses = async () => {
    if (!currentUser) return;
    try {
      const isPartnerUser = await checkIsPartnerUser();
      const docRef = doc(db, "enrolledCourses", currentUser.uid);
      const docSnap = await getDoc(docRef);
      if (docSnap.exists()) {
        const coursesData = docSnap.data().courses || [];
        const resolvedData = await resolveBundleCourses(coursesData, isPartnerUser);
        setEnrolledCourses(resolvedData);
      } else if (isPartnerUser) {
        const resolvedData = await resolveBundleCourses([], isPartnerUser);
        setEnrolledCourses(resolvedData);
      } else {
        setEnrolledCourses([]);
      }
    } catch (error) {
      console.error("Error loading courses:", error);
    }
  };

  const enrollCourse = async (course) => {
    if (!currentUser) return;

    const courseId = String(course.id || course.courseId || "");
    const alreadyEnrolled = enrolledCourses.some(
      (c) => c.courseId === courseId
    );
    if (alreadyEnrolled) {
      throw new Error("Already enrolled in this course");
    }

    // Calculate actual price - ALWAYS use offer price (course.price)
    const offerPriceStr = String(course.price || "499");
    let actualPrice = 499;
    if (offerPriceStr && offerPriceStr !== "Free") {
      const numericPrice = parseInt(offerPriceStr.replace(/[^0-9]/g, ""));
      if (!isNaN(numericPrice) && numericPrice > 0) {
        actualPrice = isPartnerSite
          ? Math.round(numericPrice * (agency?.pricingMultiplier || 1))
          : numericPrice;
      }
    }

    // --- [CRITICAL FIX] Ensure lectures is ALWAYS an Array ---
    let safeLectures = [];
    if (course.lectures && Array.isArray(course.lectures)) {
      safeLectures = course.lectures;
    } else if (course.videoId) {
      // Fallback: If single video, create a list of 1
      safeLectures = [
        {
          id: Date.now(),
          videoId: course.videoId,
          title: course.title,
          url: course.url || "",
        },
      ];
    }

    const newCourse = {
      courseId,
      title: String(course.title || "Untitled Course"),
      image: String(course.image || course.thumbnail || ""),
      instructor: String(course.instructor || "Unknown"),
      progress: 0,
      status: "in-progress",
      enrolledAt: new Date().toISOString(),
      lastAccessed: new Date().toISOString(),
      videoProgress: 0,
      totalDuration: String(course.duration || "Self Paced"), // Updated default
      watchedDuration: 0,
      price: String(course.price || "499"),
      originalPrice: String(course.originalPrice || course.price || "2499"),
      category: String(course.category || "General"),

      // [FIXED] Saving lectures as Array, NOT String
      lectures: safeLectures,

      rating: Number(course.rating || 0),
      level: String(course.level || "Beginner"),
      videoUrl: String(course.videoUrl || ""),
      youtubeId: String(course.youtubeId || course.videoId || ""),
    };

    const updatedCourses = [...enrolledCourses, newCourse];
    setEnrolledCourses(updatedCourses);

    const docRef = doc(db, "enrolledCourses", currentUser.uid);
    await setDoc(docRef, { courses: updatedCourses }, { merge: true });

    // Add payment entry for Intelligence Hub (using OFFER PRICE)
    if (actualPrice > 0) {
      await addDoc(collection(db, "payments"), {
        amount: actualPrice,
        status: "completed",
        source: isPartnerSite ? "partner" : "direct",
        partnerId: isPartnerSite ? agency?.id : null,
        partnerName: isPartnerSite ? agency?.name : null,
        type: "purchase",
        courseId: courseId,
        courseName: course.title,
        studentId: currentUser.uid,
        studentEmail: currentUser.email,
        createdAt: Timestamp.now(),
      });
    }

    // Add enrollment entry
    await addDoc(collection(db, "enrollments"), {
      courseName: course.title,
      source: isPartnerSite ? "partner" : "direct",
      studentId: currentUser.uid,
      courseId: courseId,
      price: actualPrice,
      createdAt: Timestamp.now(),
    });

    // Add to orders collection for admin tracking
    await createOrder({
      studentName: currentUser.displayName || currentUser.email,
      studentEmail: currentUser.email,
      userId: currentUser.uid,
      assetName: course.title,
      type: "course",
      saleValue: actualPrice,
      commission: isPartnerSite ? Math.round(actualPrice * 0.1) : 0,
      partnerId: isPartnerSite ? agency?.id : "direct",
      partnerName: isPartnerSite ? agency?.name : "Direct",
      courseId: courseId,
      ebookId: null,
    });
  };

  const updateCourseProgress = useCallback(
    async (courseId, progress, watchedDuration) => {
      if (!currentUser) return;

      setEnrolledCourses((prevCourses) => {
        const updatedCourses = prevCourses.map((course) => {
          if (course.courseId === courseId) {
            return {
              ...course,
              progress: Math.min(Math.round(progress), 100),
              watchedDuration: watchedDuration,
              status: progress >= 100 ? "completed" : "in-progress",
              lastAccessed: new Date().toISOString(),
            };
          }
          return course;
        });

        // Debounce Firebase update
        if (updateTimeoutRef.current) {
          clearTimeout(updateTimeoutRef.current);
        }

        updateTimeoutRef.current = setTimeout(async () => {
          try {
            const docRef = doc(db, "enrolledCourses", currentUser.uid);
            await setDoc(docRef, { courses: updatedCourses }, { merge: true });

            // Update progress in orders collection
            await updateOrderProgress(
              currentUser.uid,
              courseId,
              Math.min(Math.round(progress), 100)
            );
          } catch (error) {
            console.error("Error updating progress:", error);
          }
        }, 3000);

        return updatedCourses;
      });
    },
    [currentUser]
  );

  const isEnrolled = useCallback(
    (courseId) => {
      if (!currentUser) return false;
      return enrolledCourses.some((course) => course.courseId === courseId);
    },
    [enrolledCourses, currentUser]
  );

  const getCourseProgress = useCallback(
    (courseId) => {
      if (!currentUser) return 0;
      const course = enrolledCourses.find((c) => c.courseId === courseId);
      return course ? course.progress : 0;
    },
    [enrolledCourses, currentUser]
  );

  const getEnrolledCourse = useCallback(
    (courseId) => {
      if (!currentUser) return undefined;
      return enrolledCourses.find((c) => c.courseId === courseId);
    },
    [enrolledCourses, currentUser]
  );

  return (
    <CourseContext.Provider
      value={{
        enrolledCourses,
        enrollCourse,
        updateCourseProgress,
        isEnrolled,
        getCourseProgress,
        getEnrolledCourse,
      }}
    >
      {children}
    </CourseContext.Provider>
  );
};
