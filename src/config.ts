import { createConfigSchematics } from "@lmstudio/sdk";

export const configSchematics = createConfigSchematics()
    .field(
        "email",
        "string",
        {
            displayName: "Confluence Email",
            subtitle: "Confluence account email for API authentication.",
            placeholder: "user@example.com"
        },
        ""
    )
    .field(
        "password",
        "string",
        {
            displayName: "Confluence API Token",
            subtitle: "API token used with the email field for Confluence basic auth.",
            placeholder: "ATATT...",
            isProtected: true,
        },
        ""
    )
    .field(
        "spaceName",
        "string",
        {
            displayName: "Confluence Space Key",
            subtitle: "Space key to ingest.",
            placeholder: "TEAM"
        },
        ""
    )
    .field(
        "confluenceBaseUrl",
        "string",
        {
            displayName: "Confluence Base URL",
            subtitle: "Confluence base URL.",
            placeholder: "https://your-domain.atlassian.net"
        },
        ""
    )
    .field(
        "cacheDirectory",
        "string",
        {
            displayName: "Cache directory",
            subtitle:
                "Folder for downloaded pages (absolute path). Empty = user home .confluence-rag",
            placeholder: "C:\\Users\\You\\confluence-rag-cache",
        },
        "",
    )
    .field(
        "syncIntervalMinutes",
        "numeric",
        {
            int: true,
            min: 1,
            max: 60,
            displayName: "Sync Interval (minutes)",
            subtitle: "Background incremental sync interval.",
            slider: { min: 1, max: 60, step: 1 },
        },
        5,
    )
    .field(
        "retrievalLimit",
        "numeric",
        {
            int: true,
            min: 1,
            displayName: "Retrieval Limit",
            subtitle: "When retrieval is triggered, this is the maximum number of chunks to return.",
            slider: { min: 1, max: 30, step: 1 },
        },
        5,
    )
    .field(
        "chunkSize",
        "numeric",
        {
            int: true,
            min: 256,
            max: 2048,
            displayName: "Chunk Size",
            subtitle: "Retrieval chunk size in tokens.",
            slider: { min: 256, max: 2048, step: 128 },
        },
        1024,
    )
    .field(
        "chunkOverlap",
        "numeric",
        {
            int: true,
            min: 0,
            max: 512,
            displayName: "Chunk Overlap",
            subtitle: "Token overlap between neighboring chunks.",
            slider: { min: 0, max: 512, step: 50 },
        },
        200,
    )
    .field(
        "retrievalAffinityThreshold",
        "numeric",
        {
            min: 0.0,
            max: 1.0,
            displayName: "Retrieval Affinity Threshold",
            subtitle: "The minimum similarity score for a chunk to be considered relevant.",
            slider: { min: 0.0, max: 1.0, step: 0.01 },
        },
        0.5,
    )
    .field(
        "model",
        "string",
        {
            displayName: "Embed model",
            subtitle: "Embed model for file analysis",
            placeholder: ""
        },
        "nomic-ai/nomic-embed-text-v1.5-GGUF"
    )
    .field(
        "injectFullContentHeader",
        "string",
        {
            displayName: "Inject Full Content - Header",
            subtitle: "Template for header when injecting full file content. Use {filesCount} for number of files.",
        },
        "This is an Enriched Context Generation scenario.\\n\\nThe following content was found in the files provided by the user.\\n"
    )
    .field(
        "injectFullContentFileTemplate",
        "string",
        {
            displayName: "Inject Full Content - File Template",
            subtitle: "Template for each file. Use {fileName}, {hierarchy}, and {content}.",
        },
        "\\n\\n** {fileName} ({hierarchy}) full content **\\n\\n{content}\\n\\n** end of {fileName} **\\n\\n"
    )
    .field(
        "injectFullContentFooter",
        "string",
        {
            displayName: "Inject Full Content - Footer",
            subtitle: "Template for footer. Use {userQuery} for the user's question.",
        },
        "Based on the content above, please provide a response to the user query.\\n\\nUser query: {userQuery}"
    )
    .build();
