/**
 * Built-in 1-click sample resume (Aarav Mehta) and target SDE II job description.
 * Generates a valid PDF 1.4 byte stream entirely in the browser so demo runs exercise the
 * exact same FastAPI `multipart/form-data` + `pypdf` extraction path as user-uploaded PDFs.
 */
export const SAMPLE_RESUME_FILENAME = "Aarav_Mehta_Resume.pdf";

export const SAMPLE_RESUME_LINES: string[] = [
  "Aarav Mehta",
  "Full-Stack Software Engineer | Bengaluru, India | aarav.mehta@example.com",
  "",
  "SUMMARY",
  "Software Engineer with 2.5 years of experience building React, Next.js, TypeScript,",
  "and Python FastAPI web applications serving 80,000+ monthly active users.",
  "",
  "TECHNICAL SKILLS",
  "Languages: TypeScript, JavaScript, Python, SQL, C++",
  "Frontend: React, Next.js (App Router), Tailwind CSS, Redux Toolkit",
  "Backend: FastAPI, Node.js, Express, REST APIs, PostgreSQL, Redis",
  "Cloud & Tools: Docker, Git, GitHub Actions, Firebase, AWS S3",
  "",
  "EXPERIENCE",
  "Software Engineer | FinFlow Labs (2023 - Present)",
  "- Architected a real-time invoice reconciliation dashboard in Next.js and FastAPI,",
  "  reducing finance team close time by 42%.",
  "- Scaled webhook ingestion pipeline using Redis queues and PostgreSQL indexing,",
  "  sustaining 1,200 requests per second at p95 latency under 180ms.",
  "- Mentored 2 junior engineers and introduced automated Playwright smoke tests.",
  "",
  "Software Engineering Intern | CloudKart (2022 - 2023)",
  "- Built role-based admin panels using React, TypeScript, and Firebase Auth.",
  "- Optimized slow SQL reporting queries, cutting dashboard load time from 6.1s to 1.4s.",
  "",
  "PROJECTS",
  "PulseNote - Collaborative Markdown Workspace",
  "- Built multi-user document sync with WebSockets and optimistic UI updates.",
  "- Deployed backend containers on Docker with zero-downtime rolling updates.",
  "",
  "EDUCATION",
  "B.Tech in Computer Science and Engineering | RV College of Engineering (2019 - 2023)",
  "CGPA: 8.8 / 10",
];

export const SAMPLE_JOB_DESCRIPTION = `Role: Software Development Engineer II (Full-Stack)
Location: Bengaluru / Hybrid

About the Role:
We are looking for a strong Full-Stack Engineer to design, build, and operate high-throughput SaaS workflows and AI-assisted developer tooling used by enterprise engineering teams.

Responsibilities:
- Design and ship responsive frontend interfaces using React, Next.js, and TypeScript.
- Build reliable, well-tested backend APIs and async pipelines using Python (FastAPI) or Node.js.
- Architect scalable relational data models in PostgreSQL and optimize caching with Redis.
- Own production observability, structured logging, metrics, and incident response (OpenTelemetry, Prometheus, Grafana).
- Design event-driven distributed workflows (Kafka or SQS) for asynchronous processing.
- Deploy and manage containerized services in Kubernetes (EKS/GKE) with Terraform IaC.

Required Qualifications:
- 2+ years building production full-stack applications with TypeScript/React and Python/FastAPI.
- Strong command of data structures, algorithms, API design, and SQL query optimization.
- Hands-on experience with Docker, CI/CD pipelines, and automated testing.

Preferred Qualifications:
- Experience with Kubernetes, Terraform, and distributed message queues (Kafka/RabbitMQ).
- Experience integrating LLM APIs, streaming responses, or WebSocket real-time systems.
- Exposure to SOC 2 security practices, OAuth2/OIDC, and multi-tenant RBAC.`;

/** Escape backslashes and parentheses so raw text stays valid inside a PDF literal string. */
function escapePdfText(input: string): string {
  return input
    .replaceAll("\\", "\\\\")
    .replaceAll("(", "\\(")
    .replaceAll(")", "\\)");
}

/**
 * Generates a valid single-page PDF 1.4 File in memory so the 1-click sample
 * flows through the exact same FastAPI + pypdf upload pipeline as real PDFs.
 */
export function buildSampleResumePdf(): File {
  const lineCommands: string[] = [
    "BT",
    "/F1 10 Tf",
    "14 TL",
    "48 750 Td",
  ];

  for (let i = 0; i < SAMPLE_RESUME_LINES.length; i += 1) {
    const line = SAMPLE_RESUME_LINES[i] ?? "";
    const fontSize = i === 0 ? 16 : 10;
    if (i === 0) {
      lineCommands.push(`/F1 ${fontSize} Tf`);
      lineCommands.push(`(${escapePdfText(line)}) Tj`);
      lineCommands.push("T*");
      lineCommands.push("/F1 10 Tf");
    } else {
      lineCommands.push(`(${escapePdfText(line)}) Tj`);
      lineCommands.push("T*");
    }
  }
  lineCommands.push("ET");

  const streamContent = lineCommands.join("\n");
  const encoder = new TextEncoder();
  const streamBytesLength = encoder.encode(streamContent).length;

  const objects: string[] = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
    `4 0 obj\n<< /Length ${streamBytesLength} >>\nstream\n${streamContent}\nendstream\nendobj\n`,
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
  ];

  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];

  for (const obj of objects) {
    offsets.push(encoder.encode(pdf).length);
    pdf += obj;
  }

  const xrefOffset = encoder.encode(pdf).length;
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += "0000000000 65535 f \n";
  for (let i = 1; i < offsets.length; i += 1) {
    const padded = String(offsets[i]).padStart(10, "0");
    pdf += `${padded} 00000 n \n`;
  }

  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  const bytes = encoder.encode(pdf);
  return new File([bytes], SAMPLE_RESUME_FILENAME, {
    type: "application/pdf",
  });
}
