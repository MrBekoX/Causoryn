using Microsoft.AspNetCore.Mvc;
namespace Shop.Controllers;

[Route("api/[controller]")]
public class StatusController
{
    [HttpGet] public string Get() => "ok";
}
