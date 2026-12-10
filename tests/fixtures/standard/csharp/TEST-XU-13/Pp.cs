using Xunit;
namespace Calc.Tests;

public class PpTests
{
#if NET10_0_OR_GREATER
    [Fact] public void Modern() { }
#else
    [Fact] public void Legacy() { }
#endif
}
