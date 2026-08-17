"""Automation Superhero — three-pane control plane over the Node agent backend."""

import reflex as rx

from .state import Change, Message, State, Workspace


def workspace_row(workspace: Workspace) -> rx.Component:
    return rx.box(
        rx.text(workspace.name, weight="bold", size="2"),
        rx.text(workspace.local_path, size="1", color_scheme="gray", trim="both"),
        padding="0.5rem 0.75rem",
        border_radius="0.375rem",
        cursor="pointer",
        width="100%",
        background=rx.cond(
            State.active_id == workspace.id, rx.color("accent", 4), "transparent"
        ),
        on_click=State.select_workspace(workspace.id),
        _hover={"background": rx.color("accent", 3)},
    )


def sidebar() -> rx.Component:
    return rx.vstack(
        rx.heading("Automation Superhero", size="4"),
        rx.cond(
            State.backend_ok,
            rx.badge("backend online", color_scheme="green", size="1"),
            rx.badge("backend offline", color_scheme="red", size="1"),
        ),
        rx.divider(),
        rx.text("Workspaces", size="2", weight="bold"),
        rx.vstack(
            rx.foreach(State.workspaces, workspace_row),
            spacing="1",
            width="100%",
        ),
        rx.divider(),
        rx.text("Add a repo", size="2", weight="bold"),
        rx.input(
            placeholder="Name",
            value=State.new_name,
            on_change=State.set_new_name,
            width="100%",
        ),
        rx.input(
            placeholder="/absolute/path/to/repo",
            value=State.new_path,
            on_change=State.set_new_path,
            width="100%",
        ),
        rx.button("Add workspace", on_click=State.add_workspace, width="100%", size="2"),
        spacing="3",
        padding="1rem",
        width="20rem",
        height="100vh",
        overflow_y="auto",
        border_right=f"1px solid {rx.color('gray', 5)}",
    )


def message_bubble(message: Message) -> rx.Component:
    is_user = message.role == "user"
    return rx.box(
        rx.text(
            rx.cond(is_user, "you", "agent"),
            size="1",
            weight="bold",
            color_scheme="gray",
        ),
        rx.markdown(message.content),
        padding="0.75rem",
        border_radius="0.5rem",
        margin_bottom="0.5rem",
        width="100%",
        background=rx.cond(is_user, rx.color("accent", 3), rx.color("gray", 3)),
    )


def chat_pane() -> rx.Component:
    return rx.vstack(
        rx.hstack(
            rx.heading(State.active_name, size="4"),
            rx.spacer(),
            rx.cond(
                State.tree_clean,
                rx.badge("tree clean", color_scheme="green", size="1"),
                rx.badge("uncommitted changes", color_scheme="amber", size="1"),
            ),
            width="100%",
            align="center",
        ),
        rx.text(State.active_path, size="1", color_scheme="gray"),
        rx.cond(
            State.error != "",
            rx.callout(State.error, icon="triangle_alert", color_scheme="red", size="1"),
            rx.fragment(),
        ),
        rx.box(
            rx.foreach(State.messages, message_bubble),
            flex="1",
            width="100%",
            overflow_y="auto",
            padding_right="0.5rem",
        ),
        rx.cond(
            State.running,
            rx.hstack(
                rx.spinner(size="1"),
                rx.text(State.activity, size="1", color_scheme="gray"),
                spacing="2",
            ),
            rx.fragment(),
        ),
        rx.hstack(
            rx.text_area(
                placeholder="Describe the change you want in this repo…",
                value=State.prompt,
                on_change=State.set_prompt,
                width="100%",
                rows="3",
                disabled=State.running,
            ),
            rx.button(
                "Send",
                on_click=State.send_prompt,
                disabled=State.running | ~State.has_workspace,
                size="3",
            ),
            width="100%",
            align="end",
            spacing="2",
        ),
        spacing="3",
        padding="1rem",
        height="100vh",
        flex="1",
        min_width="0",
    )


def change_row(change: Change) -> rx.Component:
    return rx.box(
        rx.hstack(
            rx.badge(
                change.status,
                size="1",
                color_scheme=rx.match(
                    change.status,
                    ("proposed", "amber"),
                    ("applied", "green"),
                    ("reverted", "gray"),
                    ("rejected", "red"),
                    "gray",
                ),
            ),
            rx.spacer(),
            rx.text(change.files.length().to_string() + " files", size="1"),
            width="100%",
            align="center",
        ),
        rx.text(change.summary, size="1", margin_top="0.25rem", trim="both"),
        rx.hstack(
            rx.button(
                "Diff", size="1", variant="soft", on_click=State.show_diff(change.id)
            ),
            rx.cond(
                change.status == "proposed",
                rx.hstack(
                    rx.button(
                        "Approve",
                        size="1",
                        color_scheme="green",
                        on_click=State.approve(change.id),
                    ),
                    rx.button(
                        "Reject",
                        size="1",
                        color_scheme="red",
                        variant="soft",
                        on_click=State.reject(change.id),
                    ),
                    spacing="1",
                ),
                rx.fragment(),
            ),
            rx.cond(
                change.status == "applied",
                rx.button(
                    "Revert",
                    size="1",
                    variant="soft",
                    on_click=State.revert(change.id),
                ),
                rx.fragment(),
            ),
            spacing="1",
            margin_top="0.5rem",
            wrap="wrap",
        ),
        padding="0.75rem",
        border=f"1px solid {rx.color('gray', 5)}",
        border_radius="0.5rem",
        margin_bottom="0.5rem",
        width="100%",
    )


def review_pane() -> rx.Component:
    return rx.vstack(
        rx.heading("Changes", size="4"),
        rx.text(
            "Nothing is committed until you approve it.",
            size="1",
            color_scheme="gray",
        ),
        rx.divider(),
        rx.cond(
            State.open_diff != "",
            rx.vstack(
                rx.hstack(
                    rx.text("Diff", size="2", weight="bold"),
                    rx.spacer(),
                    rx.button(
                        "Close", size="1", variant="ghost", on_click=State.close_diff
                    ),
                    width="100%",
                ),
                rx.box(
                    rx.code_block(State.open_diff, language="diff", wrap_long_lines=True),
                    max_height="45vh",
                    overflow="auto",
                    width="100%",
                ),
                width="100%",
                spacing="2",
            ),
            rx.fragment(),
        ),
        rx.box(
            rx.foreach(State.changes, change_row),
            width="100%",
            overflow_y="auto",
            flex="1",
        ),
        spacing="3",
        padding="1rem",
        width="26rem",
        height="100vh",
        border_left=f"1px solid {rx.color('gray', 5)}",
    )


def index() -> rx.Component:
    return rx.hstack(
        sidebar(),
        rx.cond(
            State.has_workspace,
            chat_pane(),
            rx.center(
                rx.vstack(
                    rx.heading("Pick a workspace", size="5"),
                    rx.text(
                        "Add a local git repo on the left to start automating it.",
                        color_scheme="gray",
                    ),
                    align="center",
                    spacing="2",
                ),
                flex="1",
                height="100vh",
            ),
        ),
        rx.cond(State.has_workspace, review_pane(), rx.fragment()),
        spacing="0",
        width="100%",
        align="start",
    )


# Theme is configured via RadixThemesPlugin in rxconfig.py.
app = rx.App()
app.add_page(index, title="Automation Superhero", on_load=State.on_load)
