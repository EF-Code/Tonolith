import "@acton/io"
import "@acton/emulation/scripts"

fun main() {
    val wallet = scripts.wallet("tonolith-testnet");
    println("PUBLIC|{}|{}|{}", wallet.address, wallet.publicKey(), wallet.walletId());
}
