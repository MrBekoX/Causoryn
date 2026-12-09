using Microsoft.AspNetCore.Mvc;
namespace Shop.Controllers;

[Controller]
[Route("api/[controller]")]
public class Handlers
{
    [HttpGet] public string Get() => "ok";
}

[NonController]
[Route("api/[controller]")]
public class HelperController : ControllerBase
{
    [HttpGet] public IActionResult Get() => Ok();
}
