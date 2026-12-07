import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema, } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import * as solidityscan from "solidityscan";
import * as fs from "fs/promises";
import archiver from "archiver";
import { getUploadPresignedUrl, initializeWebSocket, uploadToS3 } from "solidityscan/dist/src/utils.js";
const originalConsoleError = console.error.bind(console);
console.log = (...args) => {
    originalConsoleError(...args);
};
console.info = (...args) => {
    originalConsoleError(...args);
};
console.warn = (...args) => {
    originalConsoleError(...args);
};
console.debug = (...args) => {
    originalConsoleError(...args);
};
process.on("uncaughtException", (err) => {
    originalConsoleError("Uncaught exception:", err);
});
process.on("unhandledRejection", (reason) => {
    originalConsoleError("Unhandled rejection:", reason);
});
const ScanContractSchema = z.object({
    contractAddress: z.string().min(1).describe("The deployed contract address to scan"),
    chain: z.string().min(1).describe("Chain name from platform-chain.json"),
    platform: z.string().min(1).describe("Platform name from platform-chain.json"),
    apiToken: z.string().min(1).describe("SolidityScan API token"),
});
const ScanProjectSchema = z.object({
    provider: z.string().min(1).describe("Git provider (e.g., github, gitlab)"),
    projectUrl: z.string().url().describe("Full URL to the git repository"),
    projectName: z.string().min(1).describe("Name for the project scan"),
    projectBranch: z.string().default("main").describe("Branch to scan"),
    recurScans: z.boolean().default(false).describe("Enable recurring scans"),
    skipFilePaths: z.array(z.string()).default([]).describe("File paths to skip during scanning"),
    apiToken: z.string().min(1).describe("SolidityScan API token"),
});
const ScanLocalDirectorySchema = z.object({
    directoryPath: z.string().min(1).describe("Path to local directory containing Solidity files"),
    projectName: z.string().default("LocalScan").describe("Name for the local project scan"),
    apiToken: z.string().min(1).describe("SolidityScan API token"),
});
const ScanFileContentSchema = z.object({
    fileContent: z.string().min(1).describe("Raw Solidity contract source code to scan"),
    fileName: z.string().default("Contract.sol").describe("Name for the contract file"),
    projectName: z.string().default("InlineScan").describe("Name for the scan project"),
    apiToken: z.string().min(1).describe("SolidityScan API token"),
});
const ScanAndGetReportPDFSchema = z.object({
    contractAddress: z.string().min(1).describe("The deployed contract address to scan"),
    chain: z.string().min(1).describe("Chain name from platform-chain.json"),
    platform: z.string().min(1).describe("Platform name from platform-chain.json"),
    reportOptions: z.any().optional().describe("Optional report generation options expected by the SDK"),
    apiToken: z.string().min(1).describe("SolidityScan API token"),
});
const LOCAL_FILE_TOOLS = new Set(["scan_local_directory"]);
export class SolidityScanMCPServer {
    server;
    platformChainCache;
    apiKeyResolver;
    allowLocalFileTools;
    constructor(options = {}) {
        this.allowLocalFileTools = options.allowLocalFileTools ?? true;
        this.server = new Server({
            name: "solidityscan-mcp-server",
            version: "1.0.0",
        }, {
            capabilities: {
                tools: {},
            },
        });
        this.setupToolHandlers();
    }
    getServer() {
        return this.server;
    }
    setApiKeyResolver(resolver) {
        this.apiKeyResolver = resolver;
    }
    resolveContextApiKey(extra) {
        if (!this.apiKeyResolver) {
            return undefined;
        }
        return this.apiKeyResolver(extra);
    }
    setupToolHandlers() {
        this.server.setRequestHandler(ListToolsRequestSchema, async () => {
            const platformChain = await this.loadPlatformChain();
            const platformEnum = platformChain.platforms;
            const chainEnum = platformChain.chains;
            const tools = [
                {
                    name: "scan_contract",
                    description: "Scan a deployed smart contract by address for security vulnerabilities. This is a potentially long-running call; when using HTTP, prefer SSE or WebSocket transports to avoid timeouts.",
                    inputSchema: {
                        type: "object",
                        properties: {
                            contractAddress: {
                                type: "string",
                                description: "The deployed contract address to scan",
                            },
                            chain: {
                                type: "string",
                                description: "Chain name supported for the selected platform (from get_supported_platforms_chains).",
                                enum: chainEnum,
                            },
                            platform: {
                                type: "string",
                                description: "Explorer/platform name (from get_supported_platforms_chains).",
                                enum: platformEnum,
                            },
                            apiToken: {
                                type: "string",
                                description: "SolidityScan API token",
                            },
                        },
                        required: ["contractAddress", "chain", "platform"],
                    },
                },
                {
                    name: "scan_and_get_report_pdf",
                    description: "Run a quick scan and generate a PDF report for a deployed contract. This is a potentially long-running call; when using HTTP, prefer SSE or WebSocket transports to avoid timeouts.",
                    inputSchema: {
                        type: "object",
                        properties: {
                            contractAddress: {
                                type: "string",
                                description: "The deployed contract address to scan",
                            },
                            chain: {
                                type: "string",
                                description: "Chain name supported for the selected platform (from get_supported_platforms_chains).",
                                enum: chainEnum,
                            },
                            platform: {
                                type: "string",
                                description: "Explorer/platform name (from get_supported_platforms_chains).",
                                enum: platformEnum,
                            },
                            reportOptions: {
                                type: "object",
                                description: "Optional report generation options to forward to the SDK",
                            },
                            apiToken: {
                                type: "string",
                                description: "SolidityScan API token",
                            },
                        },
                        required: ["contractAddress", "chain", "platform"],
                    },
                },
                {
                    name: "get_supported_platforms_chains",
                    description: "Return supported platforms and their chains (names mapped to IDs) derived from platform-chain.json",
                    inputSchema: {
                        type: "object",
                        properties: {},
                        required: [],
                    },
                },
                {
                    name: "scan_project",
                    description: "Scan a Git repository project for security vulnerabilities. This is a potentially long-running call; when using HTTP, prefer SSE or WebSocket transports to avoid timeouts.",
                    inputSchema: {
                        type: "object",
                        properties: {
                            provider: {
                                type: "string",
                                description: "Git provider (e.g., github, gitlab)",
                            },
                            projectUrl: {
                                type: "string",
                                description: "Full URL to the git repository",
                            },
                            projectName: {
                                type: "string",
                                description: "Name for the project scan",
                            },
                            projectBranch: {
                                type: "string",
                                description: "Branch to scan",
                                default: "main",
                            },
                            recurScans: {
                                type: "boolean",
                                description: "Enable recurring scans",
                                default: false,
                            },
                            skipFilePaths: {
                                type: "array",
                                items: { type: "string" },
                                description: "File paths to skip during scanning",
                                default: [],
                            },
                            apiToken: {
                                type: "string",
                                description: "SolidityScan API token",
                            },
                        },
                        required: ["provider", "projectUrl", "projectName"],
                    },
                },
                {
                    name: "scan_local_directory",
                    description: "Scan a local directory containing Solidity files. This is a potentially long-running call; when using HTTP, prefer SSE or WebSocket transports to avoid timeouts.",
                    inputSchema: {
                        type: "object",
                        properties: {
                            directoryPath: {
                                type: "string",
                                description: "Path to local directory containing Solidity files",
                            },
                            projectName: {
                                type: "string",
                                description: "Name for the local project scan",
                                default: "LocalScan",
                            },
                            apiToken: {
                                type: "string",
                                description: "SolidityScan API token",
                            },
                        },
                        required: ["directoryPath"],
                    },
                },
                {
                    name: "scan_file_content",
                    description: "Scan raw Solidity source code content. This is a potentially long-running call; when using HTTP, prefer SSE or WebSocket transports to avoid timeouts.",
                    inputSchema: {
                        type: "object",
                        properties: {
                            fileContent: {
                                type: "string",
                                description: "Raw Solidity contract source code to scan",
                            },
                            fileName: {
                                type: "string",
                                description: "Name for the contract file",
                                default: "Contract.sol",
                            },
                            projectName: {
                                type: "string",
                                description: "Name for the scan project",
                                default: "InlineScan",
                            },
                            apiToken: {
                                type: "string",
                                description: "SolidityScan API token",
                            },
                        },
                        required: ["fileContent"],
                    },
                },
            ];
            return {
                tools: this.allowLocalFileTools
                    ? tools
                    : tools.filter((tool) => !LOCAL_FILE_TOOLS.has(tool.name)),
            };
        });
        this.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
            const { name, arguments: rawArgs } = request.params;
            if (!rawArgs) {
                throw new Error("Missing arguments in tool call");
            }
            const args = { ...rawArgs };
            const contextApiKey = this.resolveContextApiKey(extra);
            if (contextApiKey && !args.apiToken) {
                args.apiToken = contextApiKey;
            }
            try {
                if (!this.allowLocalFileTools && LOCAL_FILE_TOOLS.has(name)) {
                    throw new Error(`Tool ${name} is only available when the server runs locally`);
                }
                switch (name) {
                    case "scan_contract":
                        return await this.scanContract(args);
                    case "get_supported_platforms_chains":
                        return await this.getSupportedPlatformsChains();
                    case "scan_project":
                        return await this.scanProject(args);
                    case "scan_local_directory":
                        return await this.scanLocalDirectory(args);
                    case "scan_file_content":
                        return await this.scanFileContent(args);
                    case "scan_and_get_report_pdf":
                        return await this.scanAndGetReportPDF(args);
                    default:
                        throw new Error(`Unknown tool: ${name}`);
                }
            }
            catch (error) {
                const errorMessage = error instanceof Error ? error.message : String(error);
                return {
                    content: [
                        {
                            type: "text",
                            text: `Error executing ${name}: ${JSON.stringify(errorMessage)}`,
                        },
                    ],
                    isError: true,
                };
            }
        });
    }
    async scanAndGetReportPDF(args) {
        const parsed = ScanAndGetReportPDFSchema.parse(args);
        return this.executeScanAndGetReportPDF(parsed);
    }
    async executeScanAndGetReportPDF(parsed) {
        const token = this.getApiToken(parsed.apiToken);
        const resolved = await this.resolvePlatformAndChain(parsed.platform, parsed.chain);
        const scanPayload = {
            contract_address: parsed.contractAddress,
            contract_chain: resolved.chainName,
            contract_platform: resolved.platformName,
        };
        const scanResults = await solidityscan.quickScanContract(scanPayload, token, false);
        const { project_id, scan_id } = scanResults;
        if (!project_id || !scan_id) {
            throw new Error("Scan completed but missing project_id or scan_id. Please try again.");
        }
        const reportPayload = {
            project_id,
            scan_id,
            scan_type: "block",
        };
        if (parsed.reportOptions) {
            reportPayload.report_options = parsed.reportOptions;
        }
        const pdfInfo = await solidityscan.generateReport(reportPayload, token, false);
        if (!pdfInfo.project_id || !pdfInfo.report_id || !pdfInfo.scan_id) {
            throw new Error("Report generation failed: missing required report information.");
        }
        const pdfUrl = `https://solidityscan.com/qs-report/${pdfInfo.project_id}/${pdfInfo.report_id}/${pdfInfo.scan_id}`;
        return {
            content: [
                {
                    type: "text",
                    text: `# Scan and Report PDF\n\n**Contract:** ${parsed.contractAddress}\n**Platform:** ${resolved.platformName}\n**Chain:** ${resolved.chainName}\n\n## PDF Link\n\n${pdfUrl}\n\n`,
                },
            ],
        };
    }
    getApiToken(providedToken) {
        if (!providedToken || providedToken.trim() === "") {
            throw new Error("No API token provided. Please provide the token via request arguments (apiToken), HTTP headers (Authorization, X-API-Key), or query parameters (token, apiKey).");
        }
        return providedToken.trim();
    }
    async scanContract(args) {
        const parsed = ScanContractSchema.parse(args);
        return this.executeScanContract(parsed);
    }
    async executeScanContract(parsed) {
        const token = this.getApiToken(parsed.apiToken);
        const resolved = await this.resolvePlatformAndChain(parsed.platform, parsed.chain);
        const payload = {
            contract_address: parsed.contractAddress,
            contract_chain: resolved.chainName,
            contract_platform: resolved.platformName,
        };
        const results = await solidityscan.contractScan(payload, token, false);
        return {
            content: [
                {
                    type: "text",
                    text: `# Contract Scan Results\n\n**Contract:** ${parsed.contractAddress}\n**Platform:** ${resolved.platformName}\n**Chain:** ${resolved.chainName}\n\n## Scan Results:\n\n\`\`\`json\n${JSON.stringify(results, null, 2)}\n\`\`\``,
                },
            ],
        };
    }
    async scanProject(args) {
        const parsed = ScanProjectSchema.parse(args);
        return this.executeProjectScan(parsed);
    }
    async executeProjectScan(parsed) {
        const token = this.getApiToken(parsed.apiToken);
        const payload = {
            provider: parsed.provider,
            project_url: parsed.projectUrl,
            project_name: parsed.projectName,
            project_branch: parsed.projectBranch,
            recur_scans: parsed.recurScans,
            skip_file_paths: parsed.skipFilePaths,
        };
        const results = await solidityscan.projectScan(payload, token, false);
        return {
            content: [
                {
                    type: "text",
                    text: `# Project Scan Results\n\n**Project:** ${parsed.projectName}\n**URL:** ${parsed.projectUrl}\n**Branch:** ${parsed.projectBranch}\n\n## Scan Results:\n\n\`\`\`json\n${JSON.stringify(results, null, 2)}\n\`\`\``,
                },
            ],
        };
    }
    async loadPlatformChain() {
        if (this.platformChainCache) {
            return this.platformChainCache;
        }
        try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 10000); // 10 second timeout
            const response = await fetch("https://api.solidityscan.com/api-get-platform-chain-ids/", {
                signal: controller.signal,
            });
            clearTimeout(timeoutId);
            if (!response.ok) {
                throw new Error(`Failed to fetch platform/chain ids. Status: ${response.status}`);
            }
            const json = (await response.json());
            const data = json?.data;
            if (!data || typeof data !== "object") {
                throw new Error("Invalid platformChainData: missing data object");
            }
            const dataByPlatformName = {};
            const dataByPlatformId = {};
            const platforms = Object.keys(data);
            const chainNameSet = new Set();
            for (const platformName of platforms) {
                const entry = data[platformName];
                const chainsByName = {};
                for (const obj of entry.chains || []) {
                    const [name, id] = Object.entries(obj)[0] || [];
                    if (name) {
                        chainsByName[name] = id ?? null;
                        chainNameSet.add(name);
                    }
                }
                dataByPlatformName[platformName] = { id: entry.id, chainsByName };
                dataByPlatformId[entry.id] = platformName;
            }
            const chains = Array.from(chainNameSet).sort();
            const cache = { platforms: platforms.sort(), chains, dataByPlatformName, dataByPlatformId };
            this.platformChainCache = cache;
            return cache;
        }
        catch (err) {
            if (err instanceof Error && err.name === "AbortError") {
                originalConsoleError("Timeout loading platformChainData");
            }
            else {
                originalConsoleError("Failed to load platformChainData", err);
            }
            const empty = {
                platforms: [],
                chains: [],
                dataByPlatformName: {},
                dataByPlatformId: {},
            };
            this.platformChainCache = empty;
            return empty;
        }
    }
    async resolvePlatformAndChain(platformInput, chainInput) {
        const index = await this.loadPlatformChain();
        if (!platformInput || platformInput.trim() === "") {
            throw new Error("platform is required. Use a supported platform name or ID from get_supported_platforms_chains.");
        }
        if (!chainInput || chainInput.trim() === "") {
            throw new Error("chain is required. Use a supported chain name or ID from get_supported_platforms_chains.");
        }
        let platformName = "";
        let platformId = "";
        if (index.dataByPlatformName[platformInput]) {
            platformName = platformInput;
            platformId = index.dataByPlatformName[platformInput].id;
        }
        else if (index.dataByPlatformId[platformInput]) {
            platformId = platformInput;
            platformName = index.dataByPlatformId[platformInput];
        }
        else {
            throw new Error(`Unsupported platform: ${platformInput}. Use get_supported_platforms_chains to see allowed values.`);
        }
        const chainsByName = index.dataByPlatformName[platformName]?.chainsByName || {};
        let chainName = "";
        let chainId = null;
        if (chainsByName[chainInput] !== undefined) {
            chainName = chainInput;
            chainId = chainsByName[chainInput] ?? null;
        }
        else {
            const found = Object.entries(chainsByName).find(([name, id]) => String(id) === String(chainInput));
            if (found) {
                chainName = found[0];
                chainId = found[1] ?? null;
            }
            else {
                const available = Object.keys(chainsByName).join(", ");
                throw new Error(`Unsupported chain: ${chainInput} for platform ${platformName}. Available chains: ${available}`);
            }
        }
        return { platformId, platformName, chainId, chainName };
    }
    async getSupportedPlatformsChains() {
        const index = await this.loadPlatformChain();
        const out = {};
        for (const [platformName, { id, chainsByName }] of Object.entries(index.dataByPlatformName)) {
            out[platformName] = { id, chains: chainsByName };
        }
        return {
            content: [
                {
                    type: "text",
                    text: `# Supported Platforms and Chains\n\n\`\`\`json\n${JSON.stringify(out, null, 2)}\n\`\`\``,
                },
            ],
        };
    }
    async scanLocalDirectory(args) {
        const parsed = ScanLocalDirectorySchema.parse(args);
        return this.executeLocalDirectoryScan(parsed);
    }
    async executeLocalDirectoryScan(parsed) {
        const token = this.getApiToken(parsed.apiToken);
        try {
            await fs.access(parsed.directoryPath);
        }
        catch {
            throw new Error(`Directory not found: ${parsed.directoryPath}`);
        }
        const results = await solidityscan.analyseProject(parsed.directoryPath, token, parsed.projectName);
        return {
            content: [
                {
                    type: "text",
                    text: `# Local Directory Scan Results\n\n**Directory:** ${parsed.directoryPath}\n**Project Name:** ${parsed.projectName}\n\n## Scan Results:\n\n\`\`\`json\n${JSON.stringify(results, null, 2)}\n\`\`\``,
                },
            ],
        };
    }
    async scanFileContent(args) {
        const parsed = ScanFileContentSchema.parse(args);
        return this.executeFileContentScan(parsed);
    }
    async executeFileContentScan(parsed) {
        const token = this.getApiToken(parsed.apiToken);
        // fileName is only used as the entry name inside the zip; keep it a plain .sol name.
        if (!/^[\w.-]+\.sol$/.test(parsed.fileName)) {
            throw new Error("fileName must be a plain .sol file name, e.g. Contract.sol");
        }
        // Build the zip entirely in memory: user content never touches the server's disk.
        const zip = await zipInMemory(parsed.fileName, parsed.fileContent);
        const uploadUrl = await getUploadPresignedUrl("project.zip", token);
        if (!uploadUrl) {
            throw new Error("Failed to get upload URL from SolidityScan");
        }
        if (!(await uploadToS3(zip, uploadUrl))) {
            throw new Error("Failed to upload contract to SolidityScan");
        }
        const results = await initializeWebSocket(token, {
            type: "private_project_scan_initiate",
            body: {
                file_urls: [uploadUrl],
                project_name: parsed.projectName,
                project_visibility: "public",
                project_type: "new",
            },
        }, false);
        return {
            content: [
                {
                    type: "text",
                    text: `# File Content Scan Results\n\n**File:** ${parsed.fileName}\n**Project Name:** ${parsed.projectName}\n\n## Scan Results:\n\n\`\`\`json\n${JSON.stringify(results, null, 2)}\n\`\`\``,
                },
            ],
        };
    }
}
function zipInMemory(entryName, content) {
    return new Promise((resolve, reject) => {
        const archive = archiver("zip", { zlib: { level: 9 } });
        const chunks = [];
        archive.on("data", (chunk) => chunks.push(chunk));
        archive.on("end", () => resolve(Buffer.concat(chunks)));
        archive.on("error", reject);
        archive.append(content, { name: entryName });
        void archive.finalize();
    });
}
//# sourceMappingURL=server-core.js.map