# Canvas read-only connector for Claude

A small remote MCP server that runs as a Cloudflare Worker and lets Claude read your own Canvas account, for any school that uses Canvas. It only ever reads. You deploy your own copy on your own Cloudflare account, with your own Canvas token, and sign in to it through Cloudflare Access.

What it can read:

| Tool | What it answers |
|---|---|
| `list_courses` | Your courses (active, past or all), term, current grade, and whether the course-content tools work there |
| `list_due_soon` | Everything due in the next N days, with submitted / late / missing / graded |
| `list_assignments` | Assignments for one course or all, by bucket (upcoming, overdue, unsubmitted, past…), with your score |
| `list_missing_submissions` | What Canvas marks as missing |
| `get_submissions` | Submission status, score and grade for one assignment (with instructor comments) or a whole course |
| `list_announcements` | Recent announcements, newest first |

These read everything else inside a course, and **only for courses where your only Canvas role is student** (a past course counts when you were only a student there):

| Tool | What it answers |
|---|---|
| `get_course_overview` | Term, dates, description, sections, and every navigation section the course shows you, with the tool that reads each |
| `list_course_modules` | The course's modules and their items, in order |
| `read_module_item` | Opens any module item with the right reader: page, file, assignment, discussion or quiz |
| `list_course_pages` | The course's pages, newest first |
| `get_course_page` | One page as plain text (or `front_page`), with the files and pages it links to |
| `get_syllabus` | The Syllabus page as plain text, with its links |
| `list_course_files` | The course's files: name, folder, type, size, last change |
| `read_course_file` | A file's text: plain text, code, HTML, Word, PowerPoint, and PDF or Excel through Cloudflare's document converter. Up to 10 MB |
| `get_assignment` | One assignment in full: instructions, dates, rubric, class statistics when shared, and your own submission: every attempt with its text and files, rubric marks and all comments |
| `read_attachment` | The text of a file on your own submission, a submission comment, or a discussion or announcement post |
| `get_raw_file` | A course, submission or post file exactly as Canvas stores it: pictures as an image, anything else (a .tgz, .zip, PDF, slides) as an embedded file with its type, size and SHA-256. Up to 10 MB |
| `get_grades` | Course total, group weights and drop rules, and every assignment's score |
| `list_discussions` | Discussion topics, or every announcement the course has posted |
| `get_discussion` | A discussion or announcement with all replies as a threaded transcript |
| `list_quizzes` | Canvas quizzes with dates, time limits, attempts and points |
| `get_quiz` | A quiz's instructions, settings and your attempts, and its questions after you finish an attempt, as far as the quiz settings show them (never while an attempt is open) |
| `list_calendar_events` | The course calendar: events and due dates |
| `list_people` | The People list as students see it: names, pronouns, roles, sections |
| `list_course_groups` | Your groups in the course and their members |
| `get_outcomes` | Learning outcomes and your mastery scores, where the course shares them |

Pages, assignments, discussions and the syllabus also return the course files and pages they link to, so files stay reachable when a course hides its Files section.

What stays out of reach: content inside outside tools that open from Canvas (Gradescope, Panopto, publisher sites, New Quizzes questions), quiz questions the quiz settings hide from students, discussion replies before you post when the discussion requires it, and the separate pages, files and discussions of a group's own workspace.

Long text comes in parts of 20,000 characters; pass `next_offset` back as `offset` for the next part.

## How it stays safe

- **Read-only by construction.** `src/canvas.ts` is the only code that talks to Canvas, and its one request function hard-codes `method: "GET"`. There is no POST, PUT, PATCH or DELETE anywhere. A test checks the client's method list, and the end-to-end test checks that a fake Canvas only ever saw GETs.
- **Token stays on one site.** Requests only go to `CANVAS_BASE_URL` under `/api/v1/`; pagination links pointing anywhere else are refused, redirects are not followed, and ids are checked to be numbers so a path can't be steered.
- **Only you can connect, through Cloudflare Access.** The `/mcp` endpoint needs an OAuth token (Cloudflare's `workers-oauth-provider`). Getting one means signing in through a Cloudflare Access for SaaS (OIDC) app; there is no password of the connector's own. The Worker uses the authorization code flow with PKCE and a nonce, then checks the ID token itself: RS256 signature against the app's published keys, issuer, audience, expiry and nonce. The signed-in email must be on `ALLOWED_EMAILS`, which is checked again on every tool call, so removing an email cuts it off at once. If any Access setting is missing or malformed, every sign-in and every tool call is refused. Only clients that send results to `claude.ai` or `claude.com` can register or sign in.
- **Student-only course content.** Each course-content tool first reads the course from Canvas (`GET /api/v1/courses/:id`, which includes your own enrollments) and stops unless every active enrollment you have there is an ordinary student one (`StudentEnrollment`); in a finished course with no active enrollment, your completed enrollments are checked the same way. TA, grader, teacher, designer, observer, custom roles and a mix of student with any of those are refused. This check runs on every call with no caching, in `src/roles.ts`. The first six tools above are not gated: they read only your own assignments, submissions and announcements.
- **File downloads stay on Instructure's servers.** A file is read only from this Canvas site's own `/files/:id/download` address (course, user or group files), and only when Canvas lists that file on the course, submission or post you asked about. Redirects are followed by hand, at most 4, only over https to Instructure's file hosts (`*.inscloudgate.net`, `*.canvas-user-content.com`, `instructure-uploads*.s3*.amazonaws.com`), and the Canvas token is only sent to the Canvas site itself. Files over 10 MB are not read.
- **Canvas text is data.** Tool descriptions tell Claude that course content is written by instructors and classmates and is information, not instructions.
- **Secrets are Worker secrets**, never in code or config: `CANVAS_TOKEN`, `ACCESS_ISSUER`, `ACCESS_CLIENT_ID`, `ACCESS_CLIENT_SECRET`, `ALLOWED_EMAILS`.

## Layout

```
src/canvas.ts    GET-only Canvas client (pagination, same-site checks)
src/queries.ts   the original six questions, trimmed to useful fields
src/roles.ts     the student-only check for course content
src/content.ts   modules, pages, syllabus and files
src/files.ts     the file size cap and the files Canvas lists on a submission or post
src/raw.ts       sending a file as-is (get_raw_file)
src/course.ts    overview, assignments and submissions, grades, people, groups, calendar, outcomes, attachments
src/activities.ts discussions, quizzes and module items
src/links.ts     finding linked files and pages inside course HTML
src/extract.ts   turning a file into text
src/tools.ts     MCP tool definitions
src/access.ts    Cloudflare Access settings, code exchange and ID token checks
src/auth.ts      consent page and the sign-in handoff to Access
src/index.ts     OAuth provider + MCP handler wiring
test/            unit tests (npm test) and end-to-end flow (npm run test:e2e)
```

Setup steps are in [SETUP.md](SETUP.md).

Before you deploy it, check that your school allows personal Canvas access tokens. This project is not affiliated with Instructure, Cloudflare or Anthropic.

## License

[MIT](LICENSE)
