using Xunit;
namespace Calc.Tests;

public abstract class RepositoryContract
{
    [Fact] public void StartsEmpty() { }
    [Fact] public void Adds() { }
}

public class MemoryRepositoryTests : RepositoryContract
{
    [Fact] public void MemorySpecific() { }
}

public class FileRepositoryTests : RepositoryContract { }
