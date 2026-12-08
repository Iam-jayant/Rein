"use client"

import type React from "react"
import {
	createContext,
	useContext,
	useState,
	useCallback,
	useEffect,
	useRef,
	useMemo,
} from "react"
import { getLocalStorageItem } from "../utils/safeLocalStorage"
import {
	applySharedFileEvent,
	type SharedFileEvent,
	type SharedFileInfo,
} from "../utils/sharedFileEvents"

export type { SharedFileInfo }

export interface DirectoryItem {
	name: string
	path: string
	isDir: boolean
	size: number
	mimeType: string
	modifiedAt: number
}

interface FileShareContextType {
	/** Files known to this client (host or remote) */
	sharedFiles: SharedFileInfo[]
	/** Upload a file; returns the fileId or throws */
	uploadFile: (file: File) => Promise<string>
	/** Delete a file from the shared store */
	deleteFile: (fileId: string) => Promise<void>
	/** Whether the send-file overlay is open */
	overlayOpen: boolean
	setOverlayOpen: (open: boolean) => void
	/** Upload progress per fileId (0–100) */
	uploadProgress: Record<string, number>
	/** Remote directory explorer state & handlers */
	currentPath: string
	parentPath: string | null
	directoryItems: DirectoryItem[]
	selectedItem: DirectoryItem | null
	setSelectedItem: (item: DirectoryItem | null) => void
	isLoadingDir: boolean
	fetchDirectory: (dirPath?: string) => Promise<void>
	downloadFileByPath: (filePath: string, name: string) => void
}

const FileShareContext = createContext<FileShareContextType | null>(null)

export const useFileShare = () => {
	const ctx = useContext(FileShareContext)
	if (!ctx) throw new Error("useFileShare must be inside FileShareProvider")
	return ctx
}

function getToken(): string | null {
	if (typeof window === "undefined") return null
	return (
		new URLSearchParams(window.location.search).get("token") ||
		getLocalStorageItem("rein_auth_token")
	)
}

function authQuery(): string {
	const token = getToken()
	return token ? `?token=${encodeURIComponent(token)}` : ""
}

export function FileShareProvider({ children }: { children: React.ReactNode }) {
	const [sharedFiles, setSharedFiles] = useState<SharedFileInfo[]>([])
	const [overlayOpen, setOverlayOpen] = useState(false)
	const [uploadProgress, setUploadProgress] = useState<Record<string, number>>(
		{},
	)
	const [currentPath, setCurrentPath] = useState<string>("")
	const [parentPath, setParentPath] = useState<string | null>(null)
	const [directoryItems, setDirectoryItems] = useState<DirectoryItem[]>([])
	const [selectedItem, setSelectedItem] = useState<DirectoryItem | null>(null)
	const [isLoadingDir, setIsLoadingDir] = useState<boolean>(false)

	const esRef = useRef<EventSource | null>(null)
	const reqSeqRef = useRef(0)
	const directoryAbortRef = useRef<AbortController | null>(null)
	const uploadXhrsRef = useRef<Set<XMLHttpRequest>>(new Set())
	const uploadSequenceRef = useRef(0)
	const currentPathRef = useRef("")
	const overlayOpenRef = useRef(overlayOpen)
	overlayOpenRef.current = overlayOpen

	const fetchDirectory = useCallback(async (dirPath?: string) => {
		const seq = ++reqSeqRef.current
		directoryAbortRef.current?.abort()
		const controller = new AbortController()
		directoryAbortRef.current = controller
		setIsLoadingDir(true)
		setSelectedItem(null)
		try {
			const token = getToken()
			const url = `/api/files/browse${dirPath ? `?path=${encodeURIComponent(dirPath)}` : ""}${token ? `${dirPath ? "&" : "?"}token=${encodeURIComponent(token)}` : ""}`
			const res = await fetch(url, {
				headers: token ? { Authorization: `Bearer ${token}` } : {},
				signal: controller.signal,
			})
			if (!res.ok) {
				throw new Error(`Directory browse failed with status ${res.status}`)
			}
			const data = (await res.json()) as {
				currentPath: string
				parentPath: string | null
				items: DirectoryItem[]
			}
			if (seq === reqSeqRef.current && data.currentPath) {
				setCurrentPath(data.currentPath)
				currentPathRef.current = data.currentPath
				setParentPath(data.parentPath)
				setDirectoryItems(data.items ?? [])
			}
		} catch (e) {
			if (!controller.signal.aborted) {
				console.error("Failed to browse directory:", e)
			}
		} finally {
			if (directoryAbortRef.current === controller) {
				directoryAbortRef.current = null
			}
			if (seq === reqSeqRef.current) {
				setIsLoadingDir(false)
			}
		}
	}, [])

	useEffect(() => {
		return () => {
			directoryAbortRef.current?.abort()
			for (const xhr of uploadXhrsRef.current) xhr.abort()
			uploadXhrsRef.current.clear()
		}
	}, [])

	useEffect(() => {
		if (overlayOpen) {
			fetchDirectory(currentPathRef.current || undefined)
		}
	}, [overlayOpen, fetchDirectory])

	useEffect(() => {
		const token = getToken()
		const sseUrl = `/api/files/events${token ? `?token=${encodeURIComponent(token)}` : ""}`
		const es = new EventSource(sseUrl)
		esRef.current = es

		es.onmessage = (ev) => {
			try {
				const msg = JSON.parse(ev.data) as SharedFileEvent

				if (msg.type === "incoming-file" || msg.type === "snapshot") {
					setSharedFiles((prev) => applySharedFileEvent(prev, msg))
					// Refresh directory when overlay is open
					if (overlayOpenRef.current) {
						fetchDirectory(currentPathRef.current || undefined)
					}
				} else if (msg.type === "file-deleted") {
					setSharedFiles((prev) => applySharedFileEvent(prev, msg))
				}
			} catch {}
		}

		es.onerror = () => {}

		return () => {
			es.close()
		}
	}, [fetchDirectory])

	const uploadFile = useCallback(
		async (file: File): Promise<string> => {
			const tempId = `upload-${crypto.randomUUID?.() ?? `${Date.now()}-${++uploadSequenceRef.current}`}`
			setUploadProgress((p) => ({ ...p, [tempId]: 0 }))

			const formData = new FormData()
			formData.append("file", file)

			const token = getToken()

			return new Promise<string>((resolve, reject) => {
				const xhr = new XMLHttpRequest()
				uploadXhrsRef.current.add(xhr)
				let settled = false
				const cleanup = () => uploadXhrsRef.current.delete(xhr)
				const fail = (error: Error) => {
					if (settled) return
					settled = true
					cleanup()
					setUploadProgress((p) => {
						const next = { ...p }
						delete next[tempId]
						return next
					})
					reject(error)
				}
				xhr.open("POST", `/api/files/upload${authQuery()}`)
				if (token) xhr.setRequestHeader("Authorization", `Bearer ${token}`)

				xhr.upload.onprogress = (e) => {
					if (e.lengthComputable) {
						const pct = Math.round((e.loaded / e.total) * 100)
						setUploadProgress((p) =>
							p[tempId] === pct ? p : { ...p, [tempId]: pct },
						)
					}
				}

				xhr.onload = () => {
					if (settled) return
					settled = true
					cleanup()
					setUploadProgress((p) => {
						const next = { ...p }
						delete next[tempId]
						return next
					})
					if (xhr.status === 200) {
						try {
							const resp = JSON.parse(xhr.responseText) as { fileId?: string }
							const realId = resp.fileId ?? tempId
							if (esRef.current?.readyState !== EventSource.OPEN) {
								fetchDirectory(currentPathRef.current || undefined)
							}
							resolve(realId)
						} catch (err) {
							reject(
								new Error(`Failed to parse upload response: ${String(err)}`),
							)
						}
					} else {
						let serverError: string | undefined
						try {
							serverError = (JSON.parse(xhr.responseText) as { error?: string })
								.error
						} catch {}
						reject(
							new Error(
								`Upload failed: ${serverError ?? `status ${xhr.status}`}`,
							),
						)
					}
				}

				xhr.onerror = () => fail(new Error("Network error during upload"))
				xhr.onabort = () => fail(new Error("Upload was aborted"))

				xhr.send(formData)
			})
		},
		[fetchDirectory],
	)

	const downloadFileByPath = useCallback((filePath: string, name: string) => {
		const token = getToken()
		const url = `/api/files/download?path=${encodeURIComponent(filePath)}${token ? `&token=${encodeURIComponent(token)}` : ""}`
		const a = document.createElement("a")
		a.href = url
		a.download = name
		document.body.appendChild(a)
		a.click()
		document.body.removeChild(a)
	}, [])

	const deleteFile = useCallback(async (fileId: string) => {
		const token = getToken()
		const res = await fetch(
			`/api/files?fileId=${encodeURIComponent(fileId)}${token ? `&token=${encodeURIComponent(token)}` : ""}`,
			{
				method: "DELETE",
				headers: token ? { Authorization: `Bearer ${token}` } : {},
			},
		)
		if (!res.ok) {
			throw new Error(`File deletion failed with status ${res.status}`)
		}
	}, [])

	const contextValue = useMemo(
		() => ({
			sharedFiles,
			uploadFile,
			deleteFile,
			overlayOpen,
			setOverlayOpen,
			uploadProgress,
			currentPath,
			parentPath,
			directoryItems,
			selectedItem,
			setSelectedItem,
			isLoadingDir,
			fetchDirectory,
			downloadFileByPath,
		}),
			[
				sharedFiles,
				uploadFile,
				deleteFile,
				overlayOpen,
				uploadProgress,
				currentPath,
				parentPath,
				directoryItems,
				selectedItem,
				isLoadingDir,
				fetchDirectory,
				downloadFileByPath,
			],
		)

	return (
		<FileShareContext.Provider value={contextValue}>
			{children}
		</FileShareContext.Provider>
	)
}
