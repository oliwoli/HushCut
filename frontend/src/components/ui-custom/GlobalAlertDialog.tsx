import { useEffect, useRef, useState } from "react";
import { EventsEmit, EventsOn } from "@wails/runtime";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

import { useAppState } from "@/stores/appSync";
import { AlertTriangle, ChevronRightIcon, CircleAlert, Info, SirenIcon, XCircle } from "lucide-react"; // or whichever icons you prefer
import { buttonVariants } from "../ui/button";
import { cn } from "@/lib/utils";
import { MarkdownRenderer } from "../MarkdownRenderer";
import { ScrollArea } from "../ui/scroll-area";
import { Separator } from "@radix-ui/react-dropdown-menu";

const getAlertIcon = (type: AlertData["severity"]) => {
  switch (type) {
    case "error":
      return <XCircle className="w-6 h-6 ml-0.5 text-red-700 mb-px" />;
    case "important":
      return <CircleAlert className="w-6 h-6 ml-0.5 text-red-700 mb-px" />;
    case "warning":
      return <AlertTriangle className="w-6 h-6 ml-0.5 text-yellow-700 mb-px" />;
    case "info":
      return <Info className="fill-teal-950/60 w-7 h-7 text-teal-700 mb-1 text-center" />;
    default:
      return <Info className="fill-teal-950/60 w-7 h-7 text-teal-700 mb-1 text-center" />;
  }
};

const davinciNotConnectedMessage = (msg: AlertData["message"]) => {
  if (!msg.includes("Is it running?")) return ""


  return (
    <div className="mt-8 space-y-2 text-gray-400 text-xs">
      <div>Own the free version of DaVinci?</div>
      Make sure to open HushCut from DaVinci by navigating to
      <div className="flex gap-1 items-center mt-2 border w-min px-4 py-2 rounded-md text-zinc-400">
        Workspace <ChevronRightIcon size={16} className="text-zinc-700" />
        Scripts <ChevronRightIcon size={16} className="text-zinc-700" />
        Edit <ChevronRightIcon size={16} className="text-zinc-700" />
        HushCut
      </div>
    </div>
  )
}


interface AlertAction {
  label: string;
  onClick: () => void;
  // Optional: Add other props like `className` if you want more customization
}

interface AlertData {
  title: string;
  message: string;
  markdown?: string;
  actions?: AlertAction[]; // Add actions array to the interface
  severity?: "error" | "warning" | "info" | "important";
}

const GlobalAlertDialog = () => {
  const [alertOpen, setAlertOpen] = useState(false);
  const [alertData, setAlertData] = useState<AlertData>({
    title: "",
    message: "",
  });

  const [internalOpen, setInternalOpen] = useState(false);
  const [dialogOpacity, setDialogOpacity] = useState(1);

  useEffect(() => {
    if (alertOpen) {
      setInternalOpen(true);
      setDialogOpacity(1);
    } else {
      setDialogOpacity(0);
      const fadeOutTimer = setTimeout(() => {
        setInternalOpen(false);
      }, 150); // Match transition duration
      return () => clearTimeout(fadeOutTimer);
    }
  }, [alertOpen]);

  const isBusy = useAppState(s => s.isBusy);
  const setBusy = useAppState(s => s.setBusy);
  const isBusyRef = useRef(isBusy);

  useEffect(() => {
    isBusyRef.current = isBusy;
  }, [isBusy]);

  const suppressAlertRef = useRef(false);
  const suppressTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const handler = (data: AlertData) => {
      console.log("alert data: ", data);
      if (suppressAlertRef.current) {
        console.log("Alert suppressed because Continue was clicked.");
        suppressAlertRef.current = false;
        if (suppressTimeoutRef.current) {
          clearTimeout(suppressTimeoutRef.current);
          suppressTimeoutRef.current = null;
        }
        setBusy(false);
        return;
      }

      // 1. Set the app to busy *when the event is received*.
      setBusy(true);

      // 2. Set the alert data and open it.
      setAlertData({
        title: data.title || "No title",
        message: data.message || "No message",
        markdown: data.markdown || "",
        actions: data.actions || [],
        severity: data.severity || "info"
      });
      setAlertOpen(true);
    };

    const alertEvent = EventsOn("showAlert", handler);
    const clearSuppressionEvent = EventsOn("clearAlertSuppression", () => {
      console.log("Alert suppression cleared by manual action.");
      suppressAlertRef.current = false;
      if (suppressTimeoutRef.current) {
        clearTimeout(suppressTimeoutRef.current);
        suppressTimeoutRef.current = null;
      }
    });

    return () => {
      if (alertEvent) alertEvent();
      if (clearSuppressionEvent) clearSuppressionEvent();
    };

  }, []);

  const syncTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Dialog open/close logic
  const handleOpenChange = (isOpen: boolean) => {
    setAlertOpen(isOpen);
    if (!isOpen) {
      setBusy(false);
      console.log("closing alert, suppressing next loop alert and requesting sync!");
      suppressAlertRef.current = true;
      if (suppressTimeoutRef.current) {
        clearTimeout(suppressTimeoutRef.current);
      }
      suppressTimeoutRef.current = setTimeout(() => {
        suppressAlertRef.current = false;
        suppressTimeoutRef.current = null;
      }, 4000);

      if (syncTimeoutRef.current) {
        clearTimeout(syncTimeoutRef.current);
      }
      syncTimeoutRef.current = setTimeout(() => {
        EventsEmit("requestSync");
        syncTimeoutRef.current = null;
      }, 50);
    } else {
      console.log("opening alert!");
    }
  };

  if (!internalOpen) return null;

  return (
    <AlertDialog open={internalOpen} onOpenChange={handleOpenChange}>
      <AlertDialogContent
        style={{ opacity: dialogOpacity, transition: 'opacity 150ms ease-in-out' }}
        disableRadixAnimations={dialogOpacity === 0
        }
        className="overflow-hidden rounded-sm"
      >
        <div
          className={`absolute top-0 w-full h-1 ${{
            error: "bg-red-700",
            important: "bg-red-700",
            warning: "bg-amber-700",
            info: "bg-teal-800",
          }[alertData.severity ?? "info"]
            }`}
        />
        <div className="w-5 h-5 px-0 p-0 absolute top-12 left-5">{getAlertIcon(alertData.severity)}</div>
        <AlertDialogHeader className="pl-11 gap-1 mt-2">
          <AlertDialogTitle className="mb-0 gap-2">
            {alertData.title}
          </AlertDialogTitle>
          <AlertDialogDescription className="mt-0 whitespace-pre-line max-h-[50vh] overflow-y-auto">
            {alertData.message}
          </AlertDialogDescription>
          {davinciNotConnectedMessage(alertData.message)}

          {alertData.markdown && (
            <ScrollArea className="max-h-[60vh] overflow-y-auto pr-2">
              <div className="mt-4">
                <Separator className="bg-teal-800 h-px" />
                <div className="prose prose-sm dark:prose-invert max-w-none max-h-2xl">
                  <MarkdownRenderer markdown={alertData.markdown} />
                </div>
              </div>
            </ScrollArea>
          )}

        </AlertDialogHeader>
        <AlertDialogFooter className="mt-1">
          <AlertDialogAction
            onClick={() => handleOpenChange(false)}
            className={cn(
              buttonVariants({
                variant: alertData.actions?.length ? "outline" : "default",
              }),
              "focus-visible:border-0 focus-visible:ring-teal-600 focus-visible:ring-2 focus-visible:bg-teal-100"
            )}
          >
            Continue
          </AlertDialogAction>          {alertData.actions && alertData.actions.map((action, index) => (
            <AlertDialogAction key={index} onClick={action.onClick}>
              {action.label}
            </AlertDialogAction>
          ))}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

export default GlobalAlertDialog;
