<?php

namespace App\Controller;

use App\Attribute\ApiRoute;
use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;

final class ApiController extends AbstractController
{
    #[ApiRoute('/things')]
    public function a(): Response
    {
        return new Response('a');
    }
}
