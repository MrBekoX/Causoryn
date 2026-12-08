<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

#[Route('/parent')]
class ParentController extends AbstractController
{
    #[Route('/a')]
    public function a(): Response
    {
        return new Response('a');
    }
}
