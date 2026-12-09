using Microsoft.AspNetCore.Mvc;
namespace Shop.Controllers;

public class Host
{
    [ApiController]
    [Route("api/nested")]
    public class NestedController : ControllerBase
    {
        [HttpGet] public IActionResult Get() => Ok();
    }
}

[ApiController]
[Route("api/internal")]
internal class InternalController : ControllerBase
{
    [HttpGet] public IActionResult Get() => Ok();
}

[ApiController]
[Route("api/visible")]
public class VisibleController : ControllerBase
{
    [HttpGet] public IActionResult Get() => Ok();
}
