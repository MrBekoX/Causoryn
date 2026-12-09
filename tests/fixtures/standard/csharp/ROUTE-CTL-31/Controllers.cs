using Microsoft.AspNetCore.Mvc;
namespace Shop.Controllers;

[ApiController]
[Route("api/[controller]")]
public class BaseDataController : ControllerBase
{
    [HttpGet("info")] public IActionResult Info() => Ok();
}

[ApiController]
[Route("api/[controller]")]
public class ExtendedDataController : BaseDataController
{
    [HttpGet("extra")] public IActionResult Extra() => Ok();
}
