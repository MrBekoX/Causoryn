using Microsoft.AspNetCore.Mvc;
namespace Shop.Controllers;

[ApiController]
[Route("api/[controller]")]
public class Invoices : ControllerBase
{
    [HttpGet] public IActionResult List() => Ok();
}
