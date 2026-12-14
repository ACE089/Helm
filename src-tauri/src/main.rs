fn main() {
    if !helm_lib::router::run_mcp_if_requested() {
        helm_lib::run();
    }
}
