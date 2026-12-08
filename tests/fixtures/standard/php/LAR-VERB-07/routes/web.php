<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

Route::view('/welcome', 'welcome', ['name' => 'Taylor']);
Route::redirect('/here', '/there');
Route::permanentRedirect('/old', '/new');
