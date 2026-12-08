<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

final class ReqController extends AbstractController
{
    #[Route('/req/{id}', requirements: ['id' => '\d+'])]
    public function a(int $id): Response
    {
        return new Response('a');
    }
}
