-- CreateTable
CREATE TABLE "CourseInterest" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "course_id" UUID NOT NULL,
    "bookmarked" BOOLEAN NOT NULL DEFAULT false,
    "request" TEXT,
    "requested_at" TIMESTAMPTZ(3),

    CONSTRAINT "CourseInterest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LessonJournal" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "lesson_id" UUID NOT NULL,
    "note" TEXT NOT NULL DEFAULT '',
    "bookmarked" BOOLEAN NOT NULL DEFAULT false,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "LessonJournal_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CourseFeedback" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "course_id" UUID NOT NULL,
    "rating" INTEGER NOT NULL,
    "review" TEXT NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "CourseFeedback_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LearningPath" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "title" TEXT NOT NULL,
    "due_at" TIMESTAMPTZ(3),

    CONSTRAINT "LearningPath_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PathStep" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "course_id" UUID NOT NULL,
    "path_id" UUID NOT NULL,
    "position" INTEGER NOT NULL,

    CONSTRAINT "PathStep_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PathMember" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "path_id" UUID NOT NULL,

    CONSTRAINT "PathMember_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TrainingEvent" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "title" TEXT NOT NULL,
    "location" TEXT NOT NULL,
    "capacity" INTEGER NOT NULL,

    CONSTRAINT "TrainingEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TrainingSession" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "event_id" UUID NOT NULL,
    "starts_at" TIMESTAMPTZ(3) NOT NULL,
    "cancelled" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "TrainingSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Registration" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "session_id" UUID NOT NULL,
    "attended" BOOLEAN,

    CONSTRAINT "Registration_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CourseInterest_organization_id_request_idx" ON "CourseInterest"("organization_id", "request");

-- CreateIndex
CREATE UNIQUE INDEX "CourseInterest_organization_id_user_id_course_id_key" ON "CourseInterest"("organization_id", "user_id", "course_id");

-- CreateIndex
CREATE UNIQUE INDEX "LessonJournal_organization_id_user_id_lesson_id_key" ON "LessonJournal"("organization_id", "user_id", "lesson_id");

-- CreateIndex
CREATE INDEX "CourseFeedback_organization_id_course_id_idx" ON "CourseFeedback"("organization_id", "course_id");

-- CreateIndex
CREATE UNIQUE INDEX "CourseFeedback_organization_id_user_id_course_id_key" ON "CourseFeedback"("organization_id", "user_id", "course_id");

-- CreateIndex
CREATE UNIQUE INDEX "LearningPath_organization_id_id_key" ON "LearningPath"("organization_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "PathStep_organization_id_path_id_position_key" ON "PathStep"("organization_id", "path_id", "position");

-- CreateIndex
CREATE UNIQUE INDEX "PathStep_organization_id_path_id_course_id_key" ON "PathStep"("organization_id", "path_id", "course_id");

-- CreateIndex
CREATE UNIQUE INDEX "PathMember_organization_id_user_id_path_id_key" ON "PathMember"("organization_id", "user_id", "path_id");

-- CreateIndex
CREATE UNIQUE INDEX "TrainingEvent_organization_id_id_key" ON "TrainingEvent"("organization_id", "id");

-- CreateIndex
CREATE INDEX "TrainingSession_organization_id_starts_at_idx" ON "TrainingSession"("organization_id", "starts_at");

-- CreateIndex
CREATE UNIQUE INDEX "TrainingSession_organization_id_id_key" ON "TrainingSession"("organization_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "Registration_organization_id_session_id_user_id_key" ON "Registration"("organization_id", "session_id", "user_id");

-- AddForeignKey
ALTER TABLE "CourseInterest" ADD CONSTRAINT "CourseInterest_organization_id_user_id_fkey" FOREIGN KEY ("organization_id", "user_id") REFERENCES "User"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CourseInterest" ADD CONSTRAINT "CourseInterest_course_id_fkey" FOREIGN KEY ("course_id") REFERENCES "Course"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LessonJournal" ADD CONSTRAINT "LessonJournal_organization_id_user_id_fkey" FOREIGN KEY ("organization_id", "user_id") REFERENCES "User"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LessonJournal" ADD CONSTRAINT "LessonJournal_lesson_id_fkey" FOREIGN KEY ("lesson_id") REFERENCES "CourseVersionVideo"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CourseFeedback" ADD CONSTRAINT "CourseFeedback_organization_id_user_id_fkey" FOREIGN KEY ("organization_id", "user_id") REFERENCES "User"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CourseFeedback" ADD CONSTRAINT "CourseFeedback_course_id_fkey" FOREIGN KEY ("course_id") REFERENCES "Course"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LearningPath" ADD CONSTRAINT "LearningPath_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PathStep" ADD CONSTRAINT "PathStep_course_id_fkey" FOREIGN KEY ("course_id") REFERENCES "Course"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PathStep" ADD CONSTRAINT "PathStep_organization_id_path_id_fkey" FOREIGN KEY ("organization_id", "path_id") REFERENCES "LearningPath"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PathMember" ADD CONSTRAINT "PathMember_organization_id_user_id_fkey" FOREIGN KEY ("organization_id", "user_id") REFERENCES "User"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PathMember" ADD CONSTRAINT "PathMember_organization_id_path_id_fkey" FOREIGN KEY ("organization_id", "path_id") REFERENCES "LearningPath"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TrainingEvent" ADD CONSTRAINT "TrainingEvent_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TrainingSession" ADD CONSTRAINT "TrainingSession_organization_id_event_id_fkey" FOREIGN KEY ("organization_id", "event_id") REFERENCES "TrainingEvent"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Registration" ADD CONSTRAINT "Registration_organization_id_user_id_fkey" FOREIGN KEY ("organization_id", "user_id") REFERENCES "User"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Registration" ADD CONSTRAINT "Registration_organization_id_session_id_fkey" FOREIGN KEY ("organization_id", "session_id") REFERENCES "TrainingSession"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CourseFeedback" ADD CONSTRAINT feedback_rating CHECK (rating BETWEEN 1 AND 5);
ALTER TABLE "TrainingEvent" ADD CONSTRAINT positive_capacity CHECK (capacity > 0);
ALTER TABLE "CourseInterest" ADD CONSTRAINT request_status CHECK (request IN ('PENDING','APPROVED','DECLINED'));
ALTER TABLE "CourseInterest" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CourseInterest" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "CourseInterest" USING (organization_id = NULLIF(current_setting('app.current_org_id',true),'')::uuid OR current_setting('app.bypass_rls',true)='true');
ALTER TABLE "LessonJournal" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "LessonJournal" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "LessonJournal" USING (organization_id = NULLIF(current_setting('app.current_org_id',true),'')::uuid OR current_setting('app.bypass_rls',true)='true');
ALTER TABLE "CourseFeedback" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CourseFeedback" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "CourseFeedback" USING (organization_id = NULLIF(current_setting('app.current_org_id',true),'')::uuid OR current_setting('app.bypass_rls',true)='true');
ALTER TABLE "LearningPath" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "LearningPath" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "LearningPath" USING (organization_id = NULLIF(current_setting('app.current_org_id',true),'')::uuid OR current_setting('app.bypass_rls',true)='true');
ALTER TABLE "PathStep" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PathStep" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "PathStep" USING (organization_id = NULLIF(current_setting('app.current_org_id',true),'')::uuid OR current_setting('app.bypass_rls',true)='true');
ALTER TABLE "PathMember" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PathMember" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "PathMember" USING (organization_id = NULLIF(current_setting('app.current_org_id',true),'')::uuid OR current_setting('app.bypass_rls',true)='true');
ALTER TABLE "TrainingEvent" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "TrainingEvent" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "TrainingEvent" USING (organization_id = NULLIF(current_setting('app.current_org_id',true),'')::uuid OR current_setting('app.bypass_rls',true)='true');
ALTER TABLE "TrainingSession" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "TrainingSession" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "TrainingSession" USING (organization_id = NULLIF(current_setting('app.current_org_id',true),'')::uuid OR current_setting('app.bypass_rls',true)='true');
ALTER TABLE "Registration" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Registration" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "Registration" USING (organization_id = NULLIF(current_setting('app.current_org_id',true),'')::uuid OR current_setting('app.bypass_rls',true)='true');