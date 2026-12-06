import "@acton/emulation/scripts"
import "@acton/emulation/testing"
import "@acton/testing/expect"
import "@wrappers/TonolithCoreV2.gen"
import "../scripts/deploy-v2-fibonacci"

get fun `test v2 Fibonacci resumes from the deployed state with another wallet`() {
    val deployer = testing.treasury("fibonacciDeployer").address;
    val keeper = testing.treasury("fibonacciKeeper").address;
    val core = TonolithCoreV2.fromStorage(fibonacciStorage());

    ensureFibonacciDeployed(core, deployer);
    runFibonacciTicks(core, deployer, 1);
    val balance = scripts.fetchAccountBalance(core.address);
    val stateHash = core.getCoreStateHashV2();

    ensureFibonacciDeployed(core, keeper);
    expect(scripts.fetchAccountBalance(core.address)).toEqual(balance);
    expect(core.getCoreStateHashV2()).toEqual(stateHash);

    runFibonacciTicks(core, keeper, 2);
    expect(core.getAdvanceCountV2()).toEqual(3);
    expect(core.getInstructionCountV2()).toEqual(3);
}
