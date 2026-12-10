using Microsoft.AspNetCore.Mvc;
namespace Shop.Controllers;

[ApiController]
[Route("api/[controller]")]
public class SyncController : ControllerBase
{
    [AcceptVerbs("GET", "POST", Route = "run")]
    public IActionResult Run() => Ok();
}
