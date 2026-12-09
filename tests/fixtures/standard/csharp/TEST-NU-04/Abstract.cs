using NUnit.Framework;
namespace Calc.Tests;

public abstract class RepositoryContract
{
    [Test] public void StartsEmpty() { }
    [Test] public void Adds() { }
}

[TestFixture]
public class MemoryRepositoryTests : RepositoryContract
{
    [Test] public void MemorySpecific() { }
}

[TestFixture]
public class FileRepositoryTests : RepositoryContract { }
