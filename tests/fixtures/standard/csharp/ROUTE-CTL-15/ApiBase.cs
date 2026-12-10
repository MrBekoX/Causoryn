using Microsoft.AspNetCore.Mvc;
namespace Shop.Controllers;

[ApiController]
[Route("api/v1/[controller]")]
public abstract class ApiBase : ControllerBase { }
